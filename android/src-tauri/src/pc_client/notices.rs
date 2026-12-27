//! サーバーの知らせを取りに行く。
//!
//! アプリを閉じている間に OS のジョブ（`Notices.kt`）から呼ばれるので、Tauri の状態を使わない。
//! 出し方と受け取り位置の置き場は Kotlin が持ち、ここは一回の要求だけを受け持つ。

use super::*;
use piep_mobile_api::{MobileNotice, MobileNotices};

const MAX_NOTICE_BYTES: usize = 512 * 1024;

/// 受け取った位置。登録し直したら番号の意味が変わるので、端末の登録と組にする。
#[derive(Serialize, Deserialize)]
struct Place {
    device: String,
    cursor: i64,
}

#[derive(Debug, Serialize)]
struct Fetched {
    place: String,
    items: Vec<MobileNotice>,
    waiting: bool,
}

/// `place` の続きを取る。初めてか、登録し直した後なら、今の位置だけを受け取る。
async fn fetch(connection: &[u8], place: &str) -> Result<Fetched, ClientError> {
    let saved = parse_saved(connection)?;
    let after = serde_json::from_str::<Place>(place)
        .ok()
        .filter(|place| place.device == saved.device_id)
        .map(|place| place.cursor);
    read(&saved.client()?, &saved, after).await
}

async fn read(
    client: &reqwest::Client,
    saved: &SavedConnection,
    after: Option<i64>,
) -> Result<Fetched, ClientError> {
    let query = after.map_or_else(String::new, |after| format!("?after={after}"));
    let request = client
        .get(format!("{}/api/notices{query}", saved.url))
        .bearer_auth(&saved.token);
    // 裏で動くので許可は求めない。理由だけを返し、設定の画面で直し方を出す。
    let response = local_network::explain(&saved.url, async {
        request
            .send()
            .await
            .map_err(|error| ClientError::from_send(&error, saved.pinned()))
    })
    .await?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Err(ClientError {
            code: "notices_unavailable",
            message: "接続先のサーバーは、まだ知らせを渡せません",
        });
    }
    let reply: MobileNotices =
        bounded_json_response(check_response(response)?, MAX_NOTICE_BYTES).await?;
    let place = Place {
        device: saved.device_id.clone(),
        cursor: reply.cursor,
    };
    Ok(Fetched {
        place: serde_json::to_string(&place).map_err(|_| ClientError::protocol())?,
        items: reply.items,
        waiting: reply.waiting,
    })
}

/// Kotlin へ返す JSON。失敗は理由の符号だけにする。
fn reply(result: Result<Fetched, ClientError>) -> String {
    match result {
        Ok(fetched) => serde_json::to_string(&fetched).unwrap_or_default(),
        Err(error) => serde_json::json!({"issue": error.code}).to_string(),
    }
}

/// `NoticeFetcher.fetch`。通信が済むまで戻らないので、画面のスレッドから呼ばない。
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_u1211snowmaple_piep_android_NoticeFetcher_fetch<'local>(
    mut env: jni::JNIEnv<'local>,
    _class: jni::objects::JClass<'local>,
    connection: jni::objects::JByteArray<'local>,
    place: jni::objects::JString<'local>,
) -> jni::sys::jstring {
    let answer = (|| {
        let connection = env.convert_byte_array(&connection).ok()?;
        let place: String = env.get_string(&place).ok()?.into();
        let answer = reply(tauri::async_runtime::block_on(fetch(&connection, &place)));
        env.new_string(answer).ok()
    })();
    answer.map_or(std::ptr::null_mut(), |answer| answer.into_raw())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved(url: &str) -> SavedConnection {
        SavedConnection {
            url: url.into(),
            fingerprint: None,
            certificate_der: None,
            token: URL_SAFE_NO_PAD.encode([7; 32]),
            device_id: "phone".into(),
            device_name: "携帯".into(),
            capabilities: vec![],
        }
    }

    /// 一度だけ答えて、届いた要求の頭を返すサーバー。
    fn server(status: &str, body: &str) -> (String, std::sync::mpsc::Receiver<String>) {
        use std::io::{Read, Write};
        let wire = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (sender, asked) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            let length = stream.read(&mut request).unwrap();
            let _ = sender.send(String::from_utf8_lossy(&request[..length]).into_owned());
            let _ = stream.write_all(wire.as_bytes());
        });
        (url, asked)
    }

    #[tokio::test]
    async fn the_next_place_is_tied_to_this_registration() {
        let body = r#"{"items":[{"id":5,"topic":"works","title":"題","text":"文","page":"work","source":"pixiv","sourceId":"1","at":9}],"cursor":5,"waiting":true}"#;
        let (url, asked) = server("200 OK", body);
        let client = reqwest::Client::new();
        let fetched = read(&client, &saved(&url), Some(3)).await.unwrap();
        assert!(
            asked
                .recv()
                .unwrap()
                .starts_with("GET /api/notices?after=3 ")
        );
        let json: serde_json::Value = serde_json::from_str(&reply(Ok(fetched))).unwrap();
        assert_eq!(json["items"][0]["sourceId"], "1");
        assert_eq!(json["waiting"], true);
        assert_eq!(json["place"], r#"{"device":"phone","cursor":5}"#);
    }

    #[tokio::test]
    async fn a_failure_is_only_a_code() {
        let client = reqwest::Client::new();
        for (status, code) in [
            ("404 Not Found", "notices_unavailable"),
            ("401 Unauthorized", "revoked"),
            ("503 Service Unavailable", "not_ready"),
        ] {
            let (url, asked) = server(status, "");
            let answer = reply(read(&client, &saved(&url), None).await);
            assert!(asked.recv().unwrap().starts_with("GET /api/notices "));
            assert_eq!(answer, format!(r#"{{"issue":"{code}"}}"#));
        }
        // 接続の記録が読めなくても、中身を返さない。
        let answer = reply(fetch(b"broken", "").await);
        assert_eq!(answer, r#"{"issue":"storage"}"#);
    }
}
