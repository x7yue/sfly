//! 本机环境（uv 和共享 venv）是否已经准备好：本地 socket 在连上控制面之前就开了，`sfly dev` 可能赶在
//! 环境准备完成之前到达（#1133）；这时等它准备完成，而不是去跑还不存在的 uv。

use std::time::Duration;

use tokio::sync::watch;

/// `sfly dev` 最多等环境准备多久：第一次安装 uv 和 Python 要下载，几分钟内能完成；
/// 控制面一直连不上时环境不会开始准备，不能无限等。
pub(crate) const DEV_WAIT: Duration = Duration::from_secs(300);

pub(crate) struct Readiness {
    ready: watch::Sender<bool>,
}

impl Readiness {
    pub(crate) fn new() -> Self {
        Self {
            ready: watch::channel(false).0,
        }
    }

    /// 环境准备完成（每次连接成功后的准备都会调用，重复调用无影响）。
    pub(crate) fn mark_ready(&self) {
        self.ready.send_replace(true);
    }

    /// 等环境准备完成，最多 `limit`；返回等到了没有。
    pub(crate) async fn wait(&self, limit: Duration) -> bool {
        let mut ready = self.ready.subscribe();
        tokio::time::timeout(limit, ready.wait_for(|ready| *ready))
            .await
            .is_ok_and(|result| result.is_ok())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMIT: Duration = Duration::from_secs(30);

    #[tokio::test]
    async fn waits_until_ready() {
        let readiness = std::sync::Arc::new(Readiness::new());
        let waiting = tokio::spawn({
            let readiness = readiness.clone();
            async move { readiness.wait(LIMIT).await }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!waiting.is_finished());
        readiness.mark_ready();
        assert!(waiting.await.unwrap());
    }

    #[tokio::test]
    async fn gives_up_after_the_limit() {
        let readiness = Readiness::new();
        assert!(!readiness.wait(Duration::from_millis(50)).await);
    }

    #[tokio::test]
    async fn returns_at_once_when_already_ready() {
        let readiness = Readiness::new();
        readiness.mark_ready();
        assert!(readiness.wait(LIMIT).await);
    }
}
