//! 更新の監視とコレクションを、サーバーの棚に頼んで変える。
//!
//! 要求 UUID を端末で作って送るので、返事が届かずに同じ要求を送り直しても一度しか効かない。
//! 変更はサーバーが控え、デスクトップ版の棚へも取り込まれる。

use super::save_requests::connection;
use super::shelf::{ShelfScope, check_scope, library_changed, response_code};
use super::*;
use piep_library_protocol::Id;
use piep_mobile_api::{
    MobileCollectionOrder, MobileCollectionWorks, MobileCreatedCollection, MobileTargetWatchOrder,
    MobileWatch, MobileWatchOrder, ReaderErrorCode as ErrorCode,
};
use reqwest::{Method, StatusCode};
use serde::{Serialize, de::DeserializeOwned};
use tauri::State;

const MAX_ANSWER_BYTES: usize = 64 * 1024;

fn refusal(status: StatusCode, code: Option<ErrorCode>) -> ClientError {
    match (status, code) {
        (StatusCode::FORBIDDEN, Some(ErrorCode::SaveNotAllowed)) => ClientError {
            code: "save_not_allowed",
            message: "この端末には、変更する許可がありません",
        },
        (StatusCode::NOT_FOUND, _) => ClientError {
            code: "not_found",
            message: "サーバーのライブラリに見つかりません。一覧を開き直してください",
        },
        (StatusCode::CONFLICT, _) => library_changed(),
        _ => ClientError {
            code: "edit_refused",
            message: "サーバーが変更を受け付けませんでした",
        },
    }
}

async fn send<T: DeserializeOwned>(
    state: &PcClientState,
    library: ShelfScope,
    method: Method,
    path: &str,
    body: &impl Serialize,
) -> Result<T, ClientError> {
    let (client, saved) = connection(state, library)?;
    let response = client
        .request(
            method,
            format!(
                "{}/api/libraries/{}/{path}",
                saved.url,
                library.library_id().get()
            ),
        )
        .bearer_auth(&saved.token)
        .timeout(REQUEST_TIMEOUT)
        .header("x-piep-subject-id", library.subject_id().get().to_string())
        .header("x-piep-sync-epoch", library.sync_epoch().get().to_string())
        .json(body)
        .send()
        .await
        .map_err(|error| ClientError::from_send(&error, saved.pinned()))?;
    let status = response.status();
    if status.is_client_error()
        && status != StatusCode::UNAUTHORIZED
        && library.matches(response.headers())
    {
        return Err(refusal(status, response_code(response).await));
    }
    let bytes = bounded_response_bytes(check_scope(response, library)?, MAX_ANSWER_BYTES).await?;
    serde_json::from_slice(&bytes).map_err(|_| ClientError::protocol())
}

#[tauri::command]
pub async fn pc_watch_work(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    work: Id,
    request: Id,
    watching: bool,
) -> Result<MobileWatch, ClientError> {
    let order = MobileWatchOrder {
        request_id: request.get().to_string(),
        watching,
    };
    let path = format!("works/{}/watching", work.get());
    send(&state, library, Method::PUT, &path, &order).await
}

/// `kind` は `author`（作者）・`series`（シリーズ）。
#[tauri::command]
pub async fn pc_watch_target(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    kind: String,
    source: String,
    key: String,
    request: Id,
    watching: bool,
) -> Result<MobileWatch, ClientError> {
    let order = MobileTargetWatchOrder {
        request_id: request.get().to_string(),
        kind,
        source,
        source_key: key,
        watching,
    };
    send(&state, library, Method::PUT, "watching", &order).await
}

#[tauri::command]
pub async fn pc_create_collection(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    title: String,
    works: Vec<String>,
    request: Id,
) -> Result<MobileCreatedCollection, ClientError> {
    let order = MobileCollectionOrder {
        request_id: request.get().to_string(),
        title,
        works,
    };
    send(&state, library, Method::POST, "collections", &order).await
}

/// 作品を足す・外す。もう入っている作品と、入っていない作品はサーバーが飛ばす。
#[tauri::command]
pub async fn pc_change_collection(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    collection: Id,
    add: Vec<String>,
    remove: Vec<String>,
    request: Id,
) -> Result<MobileCreatedCollection, ClientError> {
    let order = MobileCollectionWorks {
        request_id: request.get().to_string(),
        add,
        remove,
    };
    let path = format!("collections/{}/works", collection.get());
    send(&state, library, Method::PUT, &path, &order).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refusal_says_what_the_reader_can_do_next() {
        let code = |status, code| refusal(status, code).code;
        assert_eq!(
            code(StatusCode::FORBIDDEN, Some(ErrorCode::SaveNotAllowed)),
            "save_not_allowed"
        );
        assert_eq!(code(StatusCode::NOT_FOUND, None), "not_found");
        assert_eq!(code(StatusCode::CONFLICT, None), "library_changed");
        assert_eq!(code(StatusCode::BAD_REQUEST, None), "edit_refused");
    }
}
