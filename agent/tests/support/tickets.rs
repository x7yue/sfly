//! 能力端口的票据（#504）：假控制面用一把固定的测试钥匙签票据、在 Welcome 里下发它的公钥，格式和真的控制面一样。

use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{Value, json};
use sfly_agent::proto::PeerKey;

/// 假控制面签票据用的钥匙。
pub const SEED: [u8; 32] = [42; 32];
pub const KID: &str = "test-key";
/// 假控制面的 Agent 默认所在的项目。
pub const PROJECT: &str = "default";

pub fn now_ms() -> i64 {
    i64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap()
}

/// Welcome 里下发的公钥。
pub fn peer_key() -> PeerKey {
    PeerKey {
        kid: KID.into(),
        public_key: SigningKey::from_bytes(&SEED)
            .verifying_key()
            .to_bytes()
            .to_vec(),
    }
}

/// 用 `seed` 按给的头和内容签一张票据。
pub fn sign(seed: [u8; 32], header: &Value, payload: &Value) -> String {
    let segment = |value: &Value| URL_SAFE_NO_PAD.encode(value.to_string());
    let signed = format!("{}.{}", segment(header), segment(payload));
    let signature = SigningKey::from_bytes(&seed).sign(signed.as_bytes());
    format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes()))
}

pub fn header() -> Value {
    json!({ "alg": "EdDSA", "typ": "sfly-peer+jwt", "kid": KID })
}

/// 票据内容：调用 `audience`、属于 `project`、一小时后过期。
pub fn payload(audience: &str, project: &str) -> Value {
    let now = now_ms() / 1000;
    json!({ "iss": "sfly", "aud": audience, "sub": "agent:runner", "prj": project,
            "tsk": "t", "att": 1, "iat": now, "exp": now + 3600 })
}

/// 假控制面给「调用 `audience`」签的票据（项目 [`PROJECT`]）。
pub fn ticket(audience: &str) -> String {
    sign(SEED, &header(), &payload(audience, PROJECT))
}
