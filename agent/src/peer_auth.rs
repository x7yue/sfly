//! 能力端口的票据（#504）：控制面签名的 JWT（RFC 7519，Ed25519 签名即 RFC 8037 的 EdDSA）。
//!
//! - 调用方：任务的票据随 `AssignTask.referenced_agents` 下发（[`crate::calls`] 带在每次调用的元数据 [`TICKET_METADATA`] 里），
//!   节点代码看不到它。
//! - 被调用方：[`PeerTrust::check`] 用 Welcome、PeerKeys 里的公钥离线验签，核对 `typ`、`kid`、目标（`aud` 是自己）、
//!   项目（`prj` 是自己的项目）和过期时间（RFC 8725：只认 EdDSA，必查 aud、exp）。过期按控制面的时间判断：Welcome 带着控制面
//!   当时的时间，之后加上本机单调时钟走过的时间（ADR 0018：Agent 的系统时间不参与过期判断）。

use std::collections::HashMap;
use std::sync::RwLock;
use std::time::Instant;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;

use crate::proto::{PeerKey, Welcome};

/// 票据放在 gRPC 元数据里的键。
pub const TICKET_METADATA: &str = "sfly-peer-ticket";
/// 票据头里 `typ` 的值（和控制面 `PEER_TICKET_TYPE` 一致）。
const TICKET_TYPE: &str = "sfly-peer+jwt";

/// 验不过的两种：稍后再试（调用方当成连不上、照常重连），拒绝（票据不对，调用方不重试）。都带给人看的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// 还没收到过 Welcome（刚启动）：不知道公钥和项目，连上控制面就好。
    Later(String),
    Denied(String),
}

/// 票据说的事（验过之后）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Claims {
    pub sub: String,
    pub prj: String,
    pub aud: String,
    pub exp: i64,
    #[serde(default)]
    pub tsk: Option<String>,
    #[serde(default)]
    pub att: Option<u32>,
}

#[derive(Deserialize)]
struct Header {
    alg: String,
    typ: String,
    kid: String,
}

#[derive(Deserialize)]
struct Payload {
    iss: String,
    #[serde(flatten)]
    claims: Claims,
}

/// 从控制面得知的：这台 Agent 的项目、在用的公钥、控制面的时间。
#[derive(Debug)]
struct Trust {
    project: String,
    keys: HashMap<String, VerifyingKey>,
    server_ms: i64,
    at: Instant,
}

impl Trust {
    fn now_ms(&self) -> i64 {
        let elapsed = i64::try_from(self.at.elapsed().as_millis()).unwrap_or(i64::MAX);
        self.server_ms.saturating_add(elapsed)
    }
}

/// 从控制面得知了什么。
#[derive(Debug, Default)]
enum State {
    /// 还没收到任何 Welcome（刚启动）：稍后再试，不是票据不对。
    #[default]
    Waiting,
    /// 收到的 Welcome 没有项目（#504 之前的控制面）：这台 Agent 验不了任何票据，重试也不会好。
    NoProject,
    Trusted(Trust),
}

/// 校验票据要的东西。断线期间沿用上一次的；每次 Welcome 整个替换（重连到别的版本的控制面也一样）。
#[derive(Debug, Default)]
pub struct PeerTrust {
    state: RwLock<State>,
}

fn verifying_keys(keys: &[PeerKey]) -> HashMap<String, VerifyingKey> {
    keys.iter()
        .filter_map(|key| {
            let bytes: [u8; 32] = key.public_key.as_slice().try_into().ok()?;
            Some((key.kid.clone(), VerifyingKey::from_bytes(&bytes).ok()?))
        })
        .collect()
}

impl PeerTrust {
    /// 收到 Welcome：记下项目、公钥和控制面此刻的时间。旧版本控制面不带项目：记成「不属于任何项目」，验不过任何票据；
    /// 之后再收到带项目的 Welcome（连到新版本的控制面）就换成它。
    pub fn welcome(&self, welcome: &Welcome) {
        let state = if welcome.project.is_empty() {
            State::NoProject
        } else {
            State::Trusted(Trust {
                project: welcome.project.clone(),
                keys: verifying_keys(&welcome.peer_keys),
                server_ms: welcome.server_time_ms,
                at: Instant::now(),
            })
        };
        *self.state.write().unwrap() = state;
    }

    /// 收到 PeerKeys（轮换）：整份替换公钥。
    pub fn replace_keys(&self, keys: &[PeerKey]) {
        if let State::Trusted(trust) = &mut *self.state.write().unwrap() {
            trust.keys = verifying_keys(keys);
        }
    }

    /// 验一张票据：`own` 是这台 Agent 的名称。结果只看此刻的状态一次：通过、稍后再试、拒绝（原因写明是哪一项，
    /// 不带票据的原文）。
    pub fn check(&self, ticket: Option<&str>, own: &str) -> Result<Claims, Refusal> {
        match &*self.state.read().unwrap() {
            State::Waiting => Err(Refusal::Later(format!(
                "Agent {own} 还没连上控制面，暂时验不了票据：稍后重试"
            ))),
            State::NoProject => Err(Refusal::Denied(format!(
                "Agent {own} 不属于任何项目：控制面的 Welcome 没有下发它的项目（#504 之前的控制面），验不了票据"
            ))),
            State::Trusted(trust) => verify(trust, ticket, own).map_err(Refusal::Denied),
        }
    }
}

/// 有项目和公钥时验一张票据：不过的原因。
fn verify(trust: &Trust, ticket: Option<&str>, own: &str) -> Result<Claims, String> {
    let Some(ticket) = ticket.filter(|t| !t.is_empty()) else {
        return Err("没有带票据（调用方的 Agent 版本过旧，或者不是经平台发起的调用）".to_string());
    };
    let mut parts = ticket.split('.');
    let (Some(head), Some(body), Some(signature), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err("票据的格式不对".to_string());
    };
    let decode = |part: &str| URL_SAFE_NO_PAD.decode(part).map_err(|_| "票据的格式不对");
    let header: Header = serde_json::from_slice(&decode(head)?).map_err(|_| "票据的头不对")?;
    if header.alg != "EdDSA" || header.typ != TICKET_TYPE {
        return Err(format!(
            "票据的算法或类型不对（{}、{}）",
            header.alg, header.typ
        ));
    }
    let Some(key) = trust.keys.get(&header.kid) else {
        return Err(format!("不认识签票据的钥匙 {}", header.kid));
    };
    let signature = Signature::from_slice(&decode(signature)?).map_err(|_| "票据的签名不对")?;
    key.verify_strict(format!("{head}.{body}").as_bytes(), &signature)
        .map_err(|_| "票据的签名不对")?;
    let payload: Payload = serde_json::from_slice(&decode(body)?).map_err(|_| "票据的内容不对")?;
    let claims = payload.claims;
    if payload.iss != "sfly" {
        return Err("票据不是控制面签的".to_string());
    }
    if claims.aud != own {
        return Err(format!(
            "票据是给 Agent {} 的，不是这台（{own}）",
            claims.aud
        ));
    }
    if claims.prj != trust.project {
        return Err(format!(
            "票据是项目 {} 的，这台 Agent 属于项目 {}",
            claims.prj, trust.project
        ));
    }
    if claims.exp.saturating_mul(1000) <= trust.now_ms() {
        return Err("票据已过期".to_string());
    }
    Ok(claims)
}

#[cfg(test)]
pub(crate) mod tests {
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;

    use super::*;

    pub const SEED: [u8; 32] = [7; 32];
    const NOW_MS: i64 = 1_800_000_000_000;

    fn segment(value: &serde_json::Value) -> String {
        URL_SAFE_NO_PAD.encode(value.to_string())
    }

    /// 用 `seed` 签一张票据（测试用，和控制面同样的格式）。
    pub fn sign(seed: [u8; 32], header: serde_json::Value, payload: serde_json::Value) -> String {
        let signed = format!("{}.{}", segment(&header), segment(&payload));
        let signature = SigningKey::from_bytes(&seed).sign(signed.as_bytes());
        format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes()))
    }

    pub fn header() -> serde_json::Value {
        json!({ "alg": "EdDSA", "typ": TICKET_TYPE, "kid": "k1" })
    }

    pub fn payload() -> serde_json::Value {
        json!({ "iss": "sfly", "aud": "b", "sub": "agent:a", "prj": "proj", "tsk": "t1", "att": 1,
                "iat": NOW_MS / 1000, "exp": NOW_MS / 1000 + 600 })
    }

    pub fn trusted(seed: [u8; 32], project: &str) -> PeerTrust {
        let trust = PeerTrust::default();
        trust.welcome(&Welcome {
            project: project.into(),
            peer_keys: vec![PeerKey {
                kid: "k1".into(),
                public_key: SigningKey::from_bytes(&seed)
                    .verifying_key()
                    .to_bytes()
                    .to_vec(),
            }],
            server_time_ms: NOW_MS,
            ..Default::default()
        });
        trust
    }

    /// 被拒（不是「稍后再试」）时的原因。
    fn denied(result: Result<Claims, Refusal>) -> String {
        match result {
            Err(Refusal::Denied(reason)) => reason,
            other => panic!("应当被拒：{other:?}"),
        }
    }

    #[test]
    fn a_ticket_for_this_agent_and_project_passes() {
        let ticket = sign(SEED, header(), payload());
        let claims = trusted(SEED, "proj").check(Some(&ticket), "b").unwrap();
        assert_eq!(claims.sub, "agent:a");
        assert_eq!(claims.tsk.as_deref(), Some("t1"));
        assert_eq!(claims.att, Some(1));
    }

    #[test]
    fn each_wrong_part_is_rejected_with_its_reason() {
        let trust = trusted(SEED, "proj");
        let with = |change: &dyn Fn(&mut serde_json::Value)| {
            let mut body = payload();
            change(&mut body);
            trust.check(Some(&sign(SEED, header(), body)), "b")
        };
        assert!(with(&|_| {}).is_ok());
        assert_eq!(
            denied(with(&|p| p["aud"] = json!("c"))),
            "票据是给 Agent c 的，不是这台（b）"
        );
        assert_eq!(
            denied(with(&|p| p["prj"] = json!("other"))),
            "票据是项目 other 的，这台 Agent 属于项目 proj"
        );
        assert_eq!(
            denied(with(&|p| p["exp"] = json!(NOW_MS / 1000))),
            "票据已过期"
        );
        assert_eq!(
            denied(with(&|p| p["iss"] = json!("x"))),
            "票据不是控制面签的"
        );
        // 别的钥匙签的、签名被改的、算法不对的、不认识的钥匙。
        let other = sign([8; 32], header(), payload());
        assert_eq!(denied(trust.check(Some(&other), "b")), "票据的签名不对");
        let mut forged = sign(SEED, header(), payload());
        forged.replace_range(forged.len() - 4.., "AAAA");
        assert_eq!(denied(trust.check(Some(&forged), "b")), "票据的签名不对");
        let none = sign(
            SEED,
            json!({ "alg": "none", "typ": TICKET_TYPE, "kid": "k1" }),
            payload(),
        );
        assert_eq!(
            denied(trust.check(Some(&none), "b")),
            "票据的算法或类型不对（none、sfly-peer+jwt）"
        );
        let unknown = sign(
            SEED,
            json!({ "alg": "EdDSA", "typ": TICKET_TYPE, "kid": "k9" }),
            payload(),
        );
        assert_eq!(
            denied(trust.check(Some(&unknown), "b")),
            "不认识签票据的钥匙 k9"
        );
        assert!(denied(trust.check(None, "b")).starts_with("没有带票据"));
        assert_eq!(denied(trust.check(Some("a.b"), "b")), "票据的格式不对");
    }

    /// 控制面签的样例（testdata/peer-ticket-case.json，控制面的测试从同一把钥匙签出同一张）：这边验得过，内容一致。
    #[test]
    fn the_control_planes_sample_ticket_passes() {
        let sample: serde_json::Value =
            serde_json::from_str(include_str!("../../testdata/peer-ticket-case.json")).unwrap();
        let text = |key: &str| sample[key].as_str().unwrap().to_string();
        let public = (0..64)
            .step_by(2)
            .map(|i| u8::from_str_radix(&text("public_key_hex")[i..i + 2], 16).unwrap())
            .collect();
        let trust = PeerTrust::default();
        trust.welcome(&Welcome {
            project: text("project"),
            peer_keys: vec![PeerKey {
                kid: text("kid"),
                public_key: public,
            }],
            server_time_ms: sample["now_ms"].as_i64().unwrap(),
            ..Default::default()
        });
        let claims = trust
            .check(Some(&text("ticket")), &text("audience"))
            .unwrap();
        assert_eq!(claims.sub, "agent:runner");
        assert_eq!(claims.prj, "default");
        assert_eq!((claims.tsk.as_deref(), claims.att), (Some("t-1"), Some(3)));
    }

    /// 同一个实例走完全部状态和两个写入口（Welcome、PeerKeys），同一张票据每一步的结果：
    /// 没收到 Welcome → 稍后再试；无项目 → 拒绝（不属于任何项目）；带项目 → 通过；PeerKeys 轮换：重叠期新旧都过，
    /// 旧钥匙停用之后旧票据被拒、新钥匙签的通过；再收到无项目的 Welcome → 拒绝；无项目时收到 PeerKeys 不改状态。
    #[test]
    fn one_agent_through_every_state_and_both_ways_to_change_it() {
        let ticket = sign(SEED, header(), payload());
        let new_seed = [9; 32];
        let fresh = sign(
            new_seed,
            json!({ "alg": "EdDSA", "typ": TICKET_TYPE, "kid": "k2" }),
            payload(),
        );
        let key = |seed: [u8; 32], kid: &str| PeerKey {
            kid: kid.into(),
            public_key: SigningKey::from_bytes(&seed)
                .verifying_key()
                .to_bytes()
                .to_vec(),
        };
        let with_project = Welcome {
            project: "proj".into(),
            peer_keys: vec![key(SEED, "k1")],
            server_time_ms: NOW_MS,
            ..Default::default()
        };
        let no_project = "Agent b 不属于任何项目：控制面的 Welcome 没有下发它的项目（#504 之前的控制面），验不了票据";
        let trust = PeerTrust::default();

        assert_eq!(
            trust.check(Some(&ticket), "b"),
            Err(Refusal::Later(
                "Agent b 还没连上控制面，暂时验不了票据：稍后重试".into()
            ))
        );
        trust.welcome(&Welcome::default());
        assert_eq!(denied(trust.check(Some(&ticket), "b")), no_project);
        trust.welcome(&with_project);
        assert_eq!(trust.check(Some(&ticket), "b").unwrap().sub, "agent:a");

        // 轮换：先公布新钥匙（新旧并存），两张都过；旧钥匙停用之后只剩新的。
        trust.replace_keys(&[key(SEED, "k1"), key(new_seed, "k2")]);
        assert!(trust.check(Some(&ticket), "b").is_ok());
        assert!(trust.check(Some(&fresh), "b").is_ok());
        trust.replace_keys(&[key(new_seed, "k2")]);
        assert_eq!(
            denied(trust.check(Some(&ticket), "b")),
            "不认识签票据的钥匙 k1"
        );
        assert_eq!(trust.check(Some(&fresh), "b").unwrap().sub, "agent:a");

        trust.welcome(&Welcome::default());
        assert_eq!(denied(trust.check(Some(&fresh), "b")), no_project);
        // 无项目时收到 PeerKeys：不改状态，仍然不属于任何项目（不会变成可以验票）。
        trust.replace_keys(&[key(new_seed, "k2")]);
        assert_eq!(denied(trust.check(Some(&fresh), "b")), no_project);
    }
}
