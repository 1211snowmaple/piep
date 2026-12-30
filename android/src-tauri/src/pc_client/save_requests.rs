//! 作品の保存をサーバーに頼む。
//!
//! 依頼の UUID は送る前に端末へ控える。応答が届かなければ控えを残し、次に一覧を読むとき同じ
//! UUID で送り直すので、サーバーに届いていても二重の依頼にならない。サーバーの答えが
//! 受け付けか断りに決まったら控えを消す。

use super::device_db::{DeviceDb, records_error};
use super::local_reading::ReadingScope;
use super::shelf::{ShelfScope, check_scope, library_changed, response_code};
use super::*;
use piep_mobile_api::{
    MAX_WORK_KEYS, MobileSaveOrder, MobileSaveRequest, MobileSaveRequests, MobileSaveWithdrawal,
    MobileWorkKeys, ReaderErrorCode as ErrorCode,
};
use reqwest::{Response, StatusCode};
use rusqlite::OptionalExtension;
use std::sync::Arc;
use tauri::State;
use uuid::Uuid;

pub(super) const SAVE_ORDER_SCHEMA: &str = "CREATE TABLE save_orders (
    scope TEXT NOT NULL,
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    title TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (scope, source, source_id));";

const MAX_LIST_BYTES: usize = 1024 * 1024;

/// 依頼を続けて送っている間。一覧を読む側が、同じ控えを重ねて送らないようにする。
static SENDING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 保存を頼む作品。題は、保存できるまで一覧に出すために送る。
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveTarget {
    source: String,
    source_id: String,
    title: Option<String>,
}

/// まだサーバーの答えを受け取っていない依頼。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitingSave {
    request_id: String,
    source: String,
    source_id: String,
    title: Option<String>,
}

/// サーバーに断られた依頼。控えは消してある。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefusedSave {
    source: String,
    source_id: String,
    title: Option<String>,
    message: &'static str,
}

/// まとめて頼んだ結果。どの依頼も `refused` に入るか、受け付けられたか、控えに残っている。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveDelivery {
    accepted: usize,
    refused: Vec<RefusedSave>,
    /// 返事を受け取れずに控えへ残した数と、その理由。
    waiting: usize,
    message: Option<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveRequestList {
    allowed: bool,
    items: Vec<MobileSaveRequest>,
    waiting: Vec<WaitingSave>,
    refused: Vec<RefusedSave>,
}

/// 送った結果。`Unanswered` は届いたか分からないので控えを残す。
enum Sent {
    Accepted,
    Refused(ClientError),
    Unanswered(ClientError),
}

/// サーバーが受け付ける作品のページの URL。共有された文字列そのものは送らない。
fn work_url(source: &str, source_id: &str) -> Option<String> {
    if source_id.is_empty()
        || source_id.len() > 20
        || !source_id.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    match source {
        "pixiv" => Some(format!(
            "https://www.pixiv.net/novel/show.php?id={source_id}"
        )),
        "fanbox" => Some(format!("https://www.fanbox.cc/posts/{source_id}")),
        _ => None,
    }
}

fn unsupported_url() -> ClientError {
    ClientError {
        code: "unsupported_work_url",
        message: "保存できるのは、pixiv の小説と FANBOX の投稿です",
    }
}

fn unanswered() -> ClientError {
    ClientError {
        code: "save_unanswered",
        message: "サーバーから応答がありません。接続すると、もう一度送ります",
    }
}

/// 答えの決まっていない依頼があればその UUID を使い、無ければ新しく控える。
fn remember(
    tx: &rusqlite::Transaction<'_>,
    scope: &str,
    work: &SaveTarget,
) -> Result<WaitingSave, ClientError> {
    let SaveTarget {
        source,
        source_id,
        title,
    } = work;
    let known: Option<String> = tx
        .query_row(
            "SELECT request_id FROM save_orders WHERE scope=?1 AND source=?2 AND source_id=?3",
            [scope, source.as_str(), source_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(records_error)?;
    let request_id = match known {
        Some(id) => id,
        None => {
            let id = Uuid::new_v4().to_string();
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |since| since.as_millis() as i64);
            tx.execute(
                "INSERT INTO save_orders(scope, source, source_id, request_id, title, created_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params![scope, source, source_id, id, title, now],
            )
            .map_err(records_error)?;
            id
        }
    };
    Ok(WaitingSave {
        request_id,
        source: source.clone(),
        source_id: source_id.clone(),
        title: title.clone(),
    })
}

fn forget(
    tx: &rusqlite::Transaction<'_>,
    scope: &str,
    request_id: &str,
) -> Result<(), ClientError> {
    tx.execute(
        "DELETE FROM save_orders WHERE scope=?1 AND request_id=?2",
        [scope, request_id],
    )
    .map_err(records_error)?;
    Ok(())
}

fn waiting(tx: &rusqlite::Transaction<'_>, scope: &str) -> Result<Vec<WaitingSave>, ClientError> {
    let mut query = tx
        .prepare(
            "SELECT request_id, source, source_id, title FROM save_orders
             WHERE scope=?1 ORDER BY created_at, rowid",
        )
        .map_err(records_error)?;
    query
        .query_map([scope], |row| {
            Ok(WaitingSave {
                request_id: row.get(0)?,
                source: row.get(1)?,
                source_id: row.get(2)?,
                title: row.get(3)?,
            })
        })
        .map_err(records_error)?
        .collect::<Result<_, _>>()
        .map_err(records_error)
}

fn valid_request(request: &MobileSaveRequest) -> bool {
    Uuid::parse_str(&request.request_id).is_ok()
        && work_url(&request.source, &request.source_id).is_some()
}

/// 断りの答えを、利用者が次にすることの分かる文にする。答えと決められなければ `None`。
pub(super) fn refusal(status: StatusCode, code: Option<ErrorCode>) -> Option<ClientError> {
    match (status, code) {
        (StatusCode::BAD_REQUEST, Some(ErrorCode::UnsupportedWorkUrl)) => Some(unsupported_url()),
        (StatusCode::FORBIDDEN, Some(ErrorCode::SaveNotAllowed)) => Some(ClientError {
            code: "save_not_allowed",
            message: "この端末からは作品を保存できません",
        }),
        (StatusCode::CONFLICT, Some(ErrorCode::TooManySaveRequests)) => Some(ClientError {
            code: "too_many_save_requests",
            message: "保存を待っている作品が多すぎます。いくつか終わってから、もう一度保存してください",
        }),
        (StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND, _) => Some(ClientError {
            code: "save_refused",
            message: "サーバーが受け付けませんでした",
        }),
        _ => None,
    }
}

async fn answer(response: Response, scope: ShelfScope, order: &WaitingSave) -> Sent {
    let status = response.status();
    if status.is_client_error() && scope.matches(response.headers()) {
        let code = response_code(response).await;
        return match refusal(status, code) {
            Some(error) => Sent::Refused(error),
            None if status == StatusCode::CONFLICT => Sent::Unanswered(library_changed()),
            None => Sent::Unanswered(unanswered()),
        };
    }
    let response = match check_scope(response, scope) {
        Ok(response) => response,
        Err(error) => return Sent::Unanswered(error),
    };
    let accepted = bounded_response_bytes(response, MAX_LIST_BYTES)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<MobileSaveRequest>(&bytes).ok())
        .filter(|request| {
            request.request_id == order.request_id
                && request.source == order.source
                && request.source_id == order.source_id
        });
    match accepted {
        Some(_) => Sent::Accepted,
        None => Sent::Unanswered(ClientError::protocol()),
    }
}

fn order_request(
    client: &reqwest::Client,
    saved: &SavedConnection,
    library: ShelfScope,
    order: &WaitingSave,
) -> Result<reqwest::RequestBuilder, ClientError> {
    let url = work_url(&order.source, &order.source_id).ok_or_else(unsupported_url)?;
    Ok(client
        .post(endpoint(saved, library))
        .bearer_auth(&saved.token)
        .header("x-piep-subject-id", library.subject_id().get().to_string())
        .header("x-piep-sync-epoch", library.sync_epoch().get().to_string())
        .timeout(REQUEST_TIMEOUT)
        .json(&MobileSaveOrder {
            request_id: order.request_id.clone(),
            url,
            title: order.title.clone(),
        }))
}

fn endpoint(saved: &SavedConnection, library: ShelfScope) -> String {
    format!(
        "{}/api/libraries/{}/save-requests",
        saved.url,
        library.library_id().get()
    )
}

pub(super) fn connection(
    state: &PcClientState,
    library: ShelfScope,
) -> Result<(reqwest::Client, SavedConnection), ClientError> {
    let (generation, saved) = state.connection_snapshot()?;
    if generation != library.connection_generation() {
        return Err(library_changed());
    }
    let saved = saved.ok_or_else(ClientError::invalid_pairing)?;
    Ok((state.client(&saved)?, saved))
}

/// 一件送り、答えが決まっていれば控えを消す。
async fn deliver(
    state: &PcClientState,
    records: &DeviceDb,
    client: &reqwest::Client,
    saved: &SavedConnection,
    library: ShelfScope,
    order: &WaitingSave,
) -> Result<Sent, ClientError> {
    let sent = match order_request(client, saved, library, order)?.send().await {
        Ok(response) => answer(response, library, order).await,
        Err(_) => Sent::Unanswered(unanswered()),
    };
    if !matches!(sent, Sent::Unanswered(_)) {
        let owner = ReadingScope::from(library).owner();
        state.with_connection(library.connection_generation(), || {
            records.transaction(|tx| forget(tx, &owner, &order.request_id))
        })?;
    }
    Ok(sent)
}

/// 控えた依頼を順に送る。届かなくなったら残りは待たずに控えへ残し、どれにも当てはまる断りなら
/// 残りは送らずに同じ断りとする。
async fn deliver_all(
    state: &PcClientState,
    records: &DeviceDb,
    client: &reqwest::Client,
    saved: &SavedConnection,
    library: ShelfScope,
    orders: &[WaitingSave],
) -> Result<SaveDelivery, ClientError> {
    let mut delivery = SaveDelivery {
        accepted: 0,
        refused: Vec::new(),
        waiting: 0,
        message: None,
    };
    for (index, order) in orders.iter().enumerate() {
        let refused = |order: &WaitingSave, message| RefusedSave {
            source: order.source.clone(),
            source_id: order.source_id.clone(),
            title: order.title.clone(),
            message,
        };
        match deliver(state, records, client, saved, library, order).await? {
            Sent::Accepted => delivery.accepted += 1,
            Sent::Refused(error) => {
                delivery.refused.push(refused(order, error.message));
                if matches!(error.code, "save_not_allowed" | "too_many_save_requests") {
                    let rest = &orders[index + 1..];
                    let owner = ReadingScope::from(library).owner();
                    state.with_connection(library.connection_generation(), || {
                        records.transaction(|tx| {
                            rest.iter()
                                .try_for_each(|order| forget(tx, &owner, &order.request_id))
                        })
                    })?;
                    delivery
                        .refused
                        .extend(rest.iter().map(|order| refused(order, error.message)));
                    break;
                }
            }
            Sent::Unanswered(error) => {
                delivery.waiting = orders.len() - index;
                delivery.message = Some(error.message);
                break;
            }
        }
    }
    Ok(delivery)
}

/// 作品の保存をまとめて頼む。全部を控えてから順に送る。
#[tauri::command]
pub async fn pc_request_saves(
    state: State<'_, PcClientState>,
    records: State<'_, Arc<DeviceDb>>,
    library: ShelfScope,
    works: Vec<SaveTarget>,
) -> Result<SaveDelivery, ClientError> {
    if works.is_empty()
        || works.len() > MAX_WORK_KEYS
        || works
            .iter()
            .any(|work| work_url(&work.source, &work.source_id).is_none())
    {
        return Err(unsupported_url());
    }
    let (client, saved) = connection(&state, library)?;
    let owner = ReadingScope::from(library).owner();
    let _sending = SENDING.lock().await;
    let orders = state.with_shelf_scope(library, || {
        records.transaction(|tx| {
            works
                .iter()
                .map(|work| remember(tx, &owner, work))
                .collect::<Result<Vec<_>, _>>()
        })
    })?;
    deliver_all(&state, &records, &client, &saved, library, &orders).await
}

/// 依頼を取り下げる。待っている依頼は始まらず、済んだ依頼は一覧から消える。
///
/// サーバーに届かなくても、まだ答えの無い依頼の控えは消す。送り直しを止めるのが先で、
/// もし届いていたら結果は一覧に出る。
#[tauri::command]
pub async fn pc_withdraw_saves(
    state: State<'_, PcClientState>,
    records: State<'_, Arc<DeviceDb>>,
    library: ShelfScope,
    request_ids: Vec<String>,
) -> Result<(), ClientError> {
    if request_ids.is_empty() || request_ids.len() > MAX_WORK_KEYS {
        return Err(ClientError::protocol());
    }
    let (client, saved) = connection(&state, library)?;
    let owner = ReadingScope::from(library).owner();
    let _sending = SENDING.lock().await;
    let unsent = state.with_shelf_scope(library, || {
        records.transaction(|tx| {
            let unsent = waiting(tx, &owner)?;
            for id in &request_ids {
                forget(tx, &owner, id)?;
            }
            Ok(unsent)
        })
    })?;
    let only_unsent = request_ids
        .iter()
        .all(|id| unsent.iter().any(|order| &order.request_id == id));
    let sent = client
        .post(format!("{}/withdraw", endpoint(&saved, library)))
        .bearer_auth(&saved.token)
        .header("x-piep-subject-id", library.subject_id().get().to_string())
        .header("x-piep-sync-epoch", library.sync_epoch().get().to_string())
        .timeout(REQUEST_TIMEOUT)
        .json(&MobileSaveWithdrawal { request_ids })
        .send()
        .await
        .map_err(|error| ClientError::from_send(&error, saved.pinned()))
        .and_then(|response| check_scope(response, library));
    match sent {
        Err(_) if only_unsent => Ok(()),
        sent => sent.map(drop),
    }
}

/// 渡した作品のうち、サーバーの棚にあるものの ID。
#[tauri::command]
pub async fn pc_saved_works(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    source: String,
    ids: Vec<String>,
) -> Result<Vec<String>, ClientError> {
    let (client, saved) = connection(&state, library)?;
    let response = client
        .post(format!(
            "{}/api/libraries/{}/works/saved",
            saved.url,
            library.library_id().get()
        ))
        .bearer_auth(&saved.token)
        .timeout(REQUEST_TIMEOUT)
        .json(&MobileWorkKeys { source, ids })
        .send()
        .await
        .map_err(|error| ClientError::from_send(&error, saved.pinned()))?;
    let bytes = bounded_response_bytes(check_scope(response, library)?, MAX_LIST_BYTES).await?;
    serde_json::from_slice::<MobileWorkKeys>(&bytes)
        .map(|found| found.ids)
        .map_err(|_| ClientError::protocol())
}

/// 答えの無かった依頼を送り直してから、この端末の依頼の一覧を読む。
#[tauri::command]
pub async fn pc_save_requests(
    state: State<'_, PcClientState>,
    records: State<'_, Arc<DeviceDb>>,
    library: ShelfScope,
) -> Result<SaveRequestList, ClientError> {
    let (client, saved) = connection(&state, library)?;
    let owner = ReadingScope::from(library).owner();
    let refused = match SENDING.try_lock() {
        Ok(_sending) => {
            let orders = records.transaction(|tx| waiting(tx, &owner))?;
            deliver_all(&state, &records, &client, &saved, library, &orders)
                .await?
                .refused
        }
        // 今まとめて送っている。
        Err(_) => Vec::new(),
    };
    let response = client
        .get(endpoint(&saved, library))
        .bearer_auth(&saved.token)
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|error| ClientError::from_send(&error, saved.pinned()))?;
    let found = list_response(response, library).await?;
    state.with_connection(library.connection_generation(), || {
        Ok(SaveRequestList {
            allowed: found.allowed,
            items: found.items,
            waiting: records.transaction(|tx| waiting(tx, &owner))?,
            refused,
        })
    })
}

async fn list_response(
    response: Response,
    library: ShelfScope,
) -> Result<MobileSaveRequests, ClientError> {
    if response.status() == StatusCode::NOT_FOUND {
        return Err(ClientError {
            code: "save_requests_unavailable",
            message: "接続先のサーバーでは、携帯からの保存を使えません。サーバーを更新してください",
        });
    }
    let bytes = bounded_response_bytes(check_scope(response, library)?, MAX_LIST_BYTES).await?;
    let found: MobileSaveRequests =
        serde_json::from_slice(&bytes).map_err(|_| ClientError::protocol())?;
    if !found.items.iter().all(valid_request) {
        return Err(ClientError::protocol());
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pc_client::tests::local_response;
    use piep_library_protocol::Id;

    fn scope() -> ShelfScope {
        let id = || Id::new(Uuid::new_v4()).unwrap();
        ShelfScope::for_tests(id(), id(), id(), 1)
    }

    async fn reply(status: &str, scope: Option<ShelfScope>, body: &str) -> Response {
        let head = scope.map_or(String::new(), |scope| {
            format!(
                "X-Piep-Library-Id: {}\r\nX-Piep-Subject-Id: {}\r\nX-Piep-Sync-Epoch: {}\r\n",
                scope.library_id().get(),
                scope.subject_id().get(),
                scope.sync_epoch().get(),
            )
        });
        local_response(format!(
            "HTTP/1.1 {status}\r\n{head}Content-Length: {}\r\n\r\n{body}",
            body.len()
        ))
        .await
    }

    fn order() -> WaitingSave {
        WaitingSave {
            request_id: Uuid::new_v4().to_string(),
            source: "pixiv".into(),
            source_id: "42".into(),
            title: Some("題".into()),
        }
    }

    fn accepted(order: &WaitingSave) -> String {
        serde_json::json!({
            "requestId": order.request_id, "source": order.source, "sourceId": order.source_id,
            "status": "accepted", "reason": null, "title": null, "createdAt": 1, "updatedAt": 1,
        })
        .to_string()
    }

    #[test]
    fn an_unanswered_order_keeps_its_id_and_a_settled_one_gets_a_new_id() {
        let db = DeviceDb::in_memory();
        let ask = |scope: &str| {
            let work = SaveTarget {
                source: "pixiv".into(),
                source_id: "42".into(),
                title: Some("題".into()),
            };
            db.transaction(|tx| remember(tx, scope, &work)).unwrap()
        };
        let first = ask("a");
        assert_eq!(ask("a"), first);
        // 別の棚・利用者には、この控えを送らない。
        assert_ne!(ask("b").request_id, first.request_id);
        db.transaction(|tx| forget(tx, "a", &first.request_id))
            .unwrap();
        assert!(db.transaction(|tx| waiting(tx, "a")).unwrap().is_empty());
        assert_eq!(db.transaction(|tx| waiting(tx, "b")).unwrap().len(), 1);
        assert_ne!(ask("a").request_id, first.request_id);
    }

    #[test]
    fn only_a_decided_answer_settles_an_order() {
        tauri::async_runtime::block_on(async {
            let shelf = scope();
            let order = order();
            let sent = answer(
                reply("200 OK", Some(shelf), &accepted(&order)).await,
                shelf,
                &order,
            )
            .await;
            assert!(matches!(sent, Sent::Accepted));
            for (status, code, expected) in [
                (
                    "400 Bad Request",
                    "unsupported_work_url",
                    "unsupported_work_url",
                ),
                ("403 Forbidden", "save_not_allowed", "save_not_allowed"),
                (
                    "409 Conflict",
                    "too_many_save_requests",
                    "too_many_save_requests",
                ),
                ("400 Bad Request", "request_id_reused", "save_refused"),
            ] {
                let body = format!(r#"{{"code":"{code}"}}"#);
                match answer(reply(status, Some(shelf), &body).await, shelf, &order).await {
                    Sent::Refused(error) => assert_eq!(error.code, expected),
                    _ => panic!("{status} {code}"),
                }
            }
            let other = accepted(&super::tests::order());
            for (status, head, body) in [
                (
                    "409 Conflict",
                    Some(shelf),
                    r#"{"code":"library_changed"}"#.to_string(),
                ),
                ("503 Service Unavailable", Some(shelf), String::new()),
                ("500 Internal Server Error", Some(shelf), String::new()),
                ("401 Unauthorized", None, String::new()),
                // 途中の機器が返した断りは、サーバーの答えとして扱わない。
                (
                    "403 Forbidden",
                    None,
                    r#"{"code":"save_not_allowed"}"#.to_string(),
                ),
                ("200 OK", Some(scope()), accepted(&order)),
                ("200 OK", Some(shelf), other),
            ] {
                assert!(
                    matches!(
                        answer(reply(status, head, &body).await, shelf, &order).await,
                        Sent::Unanswered(_)
                    ),
                    "{status} {body}"
                );
            }
        });
    }

    #[test]
    fn an_order_carries_the_open_shelf_and_a_plain_work_url() {
        let shelf = scope();
        let saved = SavedConnection {
            url: "https://example.test".into(),
            fingerprint: None,
            certificate_der: None,
            token: "fixture".into(),
            device_id: String::new(),
            device_name: String::new(),
            capabilities: Vec::new(),
        };
        let order = order();
        let request = order_request(&reqwest::Client::new(), &saved, shelf, &order)
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(
            request.url().path(),
            format!("/api/libraries/{}/save-requests", shelf.library_id().get())
        );
        for (name, id) in [
            ("x-piep-subject-id", shelf.subject_id()),
            ("x-piep-sync-epoch", shelf.sync_epoch()),
        ] {
            assert_eq!(request.headers()[name], id.get().to_string().as_str());
        }
        let body: serde_json::Value =
            serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(
            body,
            serde_json::json!({
                "requestId": order.request_id,
                "url": "https://www.pixiv.net/novel/show.php?id=42",
                "title": "題",
            })
        );
        assert_eq!(
            work_url("fanbox", "7").unwrap(),
            "https://www.fanbox.cc/posts/7"
        );
        for (source, id) in [
            ("pixiv", ""),
            ("pixiv", "4&x=1"),
            ("fanbox", "../7"),
            ("other", "7"),
        ] {
            assert!(work_url(source, id).is_none(), "{source} {id}");
        }
    }

    #[test]
    fn the_list_is_read_only_from_the_open_shelf() {
        tauri::async_runtime::block_on(async {
            let shelf = scope();
            let body = format!(r#"{{"allowed":true,"items":[{}]}}"#, accepted(&order()));
            let found = list_response(reply("200 OK", Some(shelf), &body).await, shelf)
                .await
                .unwrap();
            assert!(found.allowed && found.items.len() == 1);
            for (status, head, code) in [
                ("200 OK", Some(scope()), "library_changed"),
                ("404 Not Found", Some(shelf), "save_requests_unavailable"),
            ] {
                assert_eq!(
                    list_response(reply(status, head, &body).await, shelf)
                        .await
                        .unwrap_err()
                        .code,
                    code
                );
            }
        });
    }
}
