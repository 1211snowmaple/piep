const MAX_INITIAL_RESPONSE_CAPACITY: usize = 64 * 1024;

#[derive(Debug)]
pub(crate) enum ReadBodyError {
    TooLarge,
    Read(reqwest::Error),
}

/// 宣言長で早めに打ち切り、長さが不明な場合も受信したバイト数で上限を守る。
pub(crate) async fn read_body_limited(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, ReadBodyError> {
    let content_length = response.content_length();
    if content_length.is_some_and(|length| length > max_bytes as u64) {
        return Err(ReadBodyError::TooLarge);
    }

    let initial_capacity = content_length
        .and_then(|length| usize::try_from(length).ok())
        .unwrap_or(0)
        .min(MAX_INITIAL_RESPONSE_CAPACITY);
    let mut body = Vec::with_capacity(initial_capacity);
    while let Some(chunk) = response.chunk().await.map_err(ReadBodyError::Read)? {
        if chunk.len() > max_bytes - body.len() {
            return Err(ReadBodyError::TooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn response_from_wire(wire_response: &'static [u8]) -> reqwest::Response {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 1024];
            let _ = stream.read(&mut request).await.unwrap();
            stream.write_all(wire_response).await.unwrap();
        });
        let response = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .unwrap()
            .get(format!("http://{address}/response"))
            .send()
            .await
            .unwrap();
        server.await.unwrap();
        response
    }

    #[tokio::test]
    async fn rejects_oversized_declared_length_before_reading() {
        // 本文を途中で切り、読み始めた場合の通信エラーと区別する。
        let response = response_from_wire(
            b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\na",
        )
        .await;
        assert!(matches!(
            read_body_limited(response, 4).await,
            Err(ReadBodyError::TooLarge)
        ));
    }

    #[tokio::test]
    async fn rejects_chunks_whose_total_exceeds_the_limit() {
        let response = response_from_wire(
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\nab\r\n3\r\ncde\r\n0\r\n\r\n",
        )
        .await;
        assert_eq!(response.content_length(), None);
        assert!(matches!(
            read_body_limited(response, 4).await,
            Err(ReadBodyError::TooLarge)
        ));
    }

    #[tokio::test]
    async fn accepts_a_body_exactly_at_the_limit() {
        for wire_response in [
            b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nabcd".as_slice(),
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\nab\r\n2\r\ncd\r\n0\r\n\r\n".as_slice(),
        ] {
            let response = response_from_wire(wire_response).await;
            assert_eq!(read_body_limited(response, 4).await.unwrap(), b"abcd");
        }
    }
}
