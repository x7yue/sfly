//! 下载节点包归档：边收边写进磁盘、边算 sha256；收到的字节超过上限就停，数的是实际收到的，不看 `Content-Length`。

use std::path::Path;

use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt as _;

#[derive(Debug)]
pub(super) enum SaveError {
    /// 收到的字节数超过了上限。
    TooLarge,
    /// 读响应体出错（连接断了、对方发的数据不对）。
    Read(String),
    /// 写文件出错。
    Write(std::io::Error),
}

/// 把响应体写进 `path`，不超过 `max_bytes` 个字节；返回写进去的内容的 sha256（十六进制）。
pub(super) async fn save(
    mut response: reqwest::Response,
    path: &Path,
    max_bytes: u64,
) -> Result<String, SaveError> {
    let mut file = tokio::fs::File::create(path)
        .await
        .map_err(SaveError::Write)?;
    let mut hasher = Sha256::new();
    let mut received = 0u64;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| SaveError::Read(e.to_string()))?
    {
        received = received.saturating_add(chunk.len() as u64);
        if received > max_bytes {
            return Err(SaveError::TooLarge);
        }
        hasher.update(&chunk);
        file.write_all(&chunk).await.map_err(SaveError::Write)?;
    }
    file.flush().await.map_err(SaveError::Write)?;
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    use sha2::{Digest, Sha256};
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::{TcpListener, TcpStream};

    use super::{SaveError, save};

    const LIMIT: u64 = 1 << 20;

    async fn read_request(stream: &mut TcpStream) {
        let mut seen = Vec::new();
        let mut byte = [0u8; 1];
        while !seen.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).await.unwrap();
            seen.push(byte[0]);
        }
    }

    async fn serve_body(body: Vec<u8>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/archive", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            read_request(&mut stream).await;
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(head.as_bytes()).await;
            let _ = stream.write_all(&body).await;
        });
        url
    }

    async fn fetch(url: &str) -> reqwest::Response {
        reqwest::Client::new().get(url).send().await.unwrap()
    }

    #[tokio::test]
    async fn the_body_is_written_to_the_file_and_its_sha256_returned() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("package.sflypkg");
        let body: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        let url = serve_body(body.clone()).await;

        let sha256 = save(fetch(&url).await, &path, LIMIT).await.unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), body);
        let expected: String = Sha256::digest(&body)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(sha256, expected);
    }

    #[tokio::test]
    async fn a_body_of_exactly_the_limit_is_accepted_and_one_more_byte_is_not() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("package.sflypkg");
        let url = serve_body(vec![7; LIMIT as usize]).await;
        assert!(save(fetch(&url).await, &path, LIMIT).await.is_ok());

        let url = serve_body(vec![7; LIMIT as usize + 1]).await;
        let result = save(fetch(&url).await, &path, LIMIT).await;
        assert!(matches!(result, Err(SaveError::TooLarge)));
        assert!(std::fs::metadata(&path).unwrap().len() <= LIMIT);
    }

    #[tokio::test]
    async fn a_body_that_never_ends_is_cut_off_at_the_limit_and_the_connection_closed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("package.sflypkg");
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/archive", listener.local_addr().unwrap());
        let sent = Arc::new(AtomicU64::new(0));
        let server = {
            let sent = sent.clone();
            tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                read_request(&mut stream).await;
                let head = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n";
                if stream.write_all(head.as_bytes()).await.is_err() {
                    return;
                }
                let chunk = [b"10000\r\n".as_slice(), &[0u8; 0x10000], b"\r\n"].concat();
                while stream.write_all(&chunk).await.is_ok() {
                    sent.fetch_add(0x10000, Ordering::Relaxed);
                }
            })
        };

        let result = save(fetch(&url).await, &path, LIMIT).await;

        assert!(matches!(result, Err(SaveError::TooLarge)));
        assert!(std::fs::metadata(&path).unwrap().len() <= LIMIT);
        tokio::time::timeout(Duration::from_secs(20), server)
            .await
            .expect("the server is still writing")
            .unwrap();
        assert!(sent.load(Ordering::Relaxed) < LIMIT + (32 << 20));
    }
}
