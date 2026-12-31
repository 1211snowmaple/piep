//! サーバーの新作・改稿の確認を始め、様子を見る。取得元へ行くのはサーバーで、携帯は頼むだけ。
//!
//! 待っているか動いている確認に重ねて頼んでも、サーバーは同じ確認の様子を返す。
//! 返事が届かなかったときも、様子を読み直せば始まったかが分かるので、端末には控えない。

use super::save_requests::{connection, refusal};
use super::shelf::{ShelfScope, check_scope, response_code};
use super::*;
use piep_mobile_api::{
    MobileUpdateCheck, MobileUpdateOrder, MobileUpdateRun, MobileUpdateSettings, MobileUpdateTarget,
};
use reqwest::{RequestBuilder, StatusCode};
use tauri::State;

const MAX_STATUS_BYTES: usize = 64 * 1024;

fn endpoint(saved: &SavedConnection, library: ShelfScope) -> String {
    format!(
        "{}/api/libraries/{}/update-check",
        saved.url,
        library.library_id().get()
    )
}

async fn status<T: serde::de::DeserializeOwned>(
    request: RequestBuilder,
    saved: &SavedConnection,
    library: ShelfScope,
) -> Result<T, ClientError> {
    let response = request
        .bearer_auth(&saved.token)
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|error| ClientError::from_send(&error, saved.pinned()))?;
    if response.status() == StatusCode::NOT_FOUND {
        return Err(ClientError {
            code: "update_check_unavailable",
            message: "接続先のサーバーは、まだ確認を始められません",
        });
    }
    if response.status() == StatusCode::FORBIDDEN && library.matches(response.headers()) {
        let code = response_code(response).await;
        return Err(refusal(StatusCode::FORBIDDEN, code).unwrap_or_else(ClientError::protocol));
    }
    let bytes = bounded_response_bytes(check_scope(response, library)?, MAX_STATUS_BYTES).await?;
    serde_json::from_slice(&bytes).map_err(|_| ClientError::protocol())
}

#[tauri::command]
pub async fn pc_update_check(
    state: State<'_, PcClientState>,
    library: ShelfScope,
) -> Result<MobileUpdateCheck, ClientError> {
    let (client, saved) = connection(&state, library)?;
    status(client.get(endpoint(&saved, library)), &saved, library).await
}

#[tauri::command]
pub async fn pc_start_update_check(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    new_works_only: bool,
    target: Option<MobileUpdateTarget>,
) -> Result<MobileUpdateCheck, ClientError> {
    let (client, saved) = connection(&state, library)?;
    let request = client
        .post(endpoint(&saved, library))
        .header("x-piep-subject-id", library.subject_id().get().to_string())
        .header("x-piep-sync-epoch", library.sync_epoch().get().to_string())
        .json(&MobileUpdateOrder {
            new_works_only,
            target,
        });
    status(request, &saved, library).await
}

/// 自動保存の入切・間隔・上限を変える。
#[tauri::command]
pub async fn pc_set_update_schedule(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    settings: MobileUpdateSettings,
) -> Result<MobileUpdateCheck, ClientError> {
    let (client, saved) = connection(&state, library)?;
    let request = client
        .put(format!("{}/settings", endpoint(&saved, library)))
        .header("x-piep-subject-id", library.subject_id().get().to_string())
        .header("x-piep-sync-epoch", library.sync_epoch().get().to_string())
        .json(&settings);
    status(request, &saved, library).await
}

/// これまでの確認の結果。新しい順。
#[tauri::command]
pub async fn pc_update_history(
    state: State<'_, PcClientState>,
    library: ShelfScope,
) -> Result<Vec<MobileUpdateRun>, ClientError> {
    let (client, saved) = connection(&state, library)?;
    let request = client.get(format!("{}/history", endpoint(&saved, library)));
    status(request, &saved, library).await
}

/// 待っているか動いている確認を中止する。予定は変わらない。
#[tauri::command]
pub async fn pc_cancel_update_check(
    state: State<'_, PcClientState>,
    library: ShelfScope,
) -> Result<MobileUpdateCheck, ClientError> {
    let (client, saved) = connection(&state, library)?;
    let request = client
        .delete(endpoint(&saved, library))
        .header("x-piep-subject-id", library.subject_id().get().to_string())
        .header("x-piep-sync-epoch", library.sync_epoch().get().to_string());
    status(request, &saved, library).await
}
