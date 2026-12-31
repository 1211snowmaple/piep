//! 管理の口：棚の写しの受け取りと、携帯が棚を読む許可（単独サーバーだけ）。

use super::admin_web::actor;
use super::{receive_shipment, require_admin, AdminHeaders, ApiError, ApiJson, Ctx};
use crate::library::{ContentFile, LibraryId};
use crate::server::reader::RecentWork;
use crate::server::standalone::shipment::{self, ShelfShipments, ShipError, WireChunk};
use crate::server::store::{Role, ServerStore};
use axum::body::Bytes;
use axum::extract::{Path as UrlPath, Query, State};
use axum::http::StatusCode;
use axum::response::Response;
use axum::Json;
use serde::Deserialize;
use std::sync::Arc;

impl From<ShipError> for ApiError {
    fn from(error: ShipError) -> Self {
        match error {
            ShipError::Invalid(message) => ApiError::invalid(message),
            ShipError::Conflict(message) => {
                ApiError::new(StatusCode::CONFLICT, "conflict", message)
            }
            ShipError::NotFound => ApiError::not_found(),
            ShipError::Internal(detail) => {
                log::error!("ライブラリの受け取りに失敗しました: {detail}");
                ApiError::internal()
            }
        }
    }
}

fn shipments(ctx: &Ctx) -> Result<Arc<ShelfShipments>, ApiError> {
    ctx.shipments.get().cloned().ok_or_else(ApiError::not_found)
}

async fn run<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, ShipError> + Send + 'static,
) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| ApiError::internal())?
        .map_err(ApiError::from)
}

/// 棚の操作を記録に残す。鍵やパスは載せない。
async fn audit(ctx: &Ctx, headers: &AdminHeaders, action: &str, detail: String) {
    let store = Arc::clone(&ctx.store);
    let actor = actor(headers);
    let action = action.to_owned();
    // 記録は状態の DB に書くので、実行スレッドの外で行う。
    let written = tokio::task::spawn_blocking(move || {
        store.audit("library", &action, actor, None, true, Some(&detail));
    })
    .await;
    if written.is_err() {
        log::warn!("ライブラリの操作を記録できません");
    }
}

fn json<T: serde::Serialize>(value: &T) -> Result<Json<serde_json::Value>, ApiError> {
    Ok(Json(
        serde_json::to_value(value).map_err(|_| ApiError::internal())?,
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct OpenRequest {
    library_id: LibraryId,
}

/// 受け取りを始める（同じ棚の受け取りが残っていれば続ける）。
pub(super) async fn open(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
    ApiJson(request): ApiJson<OpenRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_admin(&ctx, &headers)?;
    let shipments = shipments(&ctx)?;
    let activity = receive_shipment(&ctx).await?;
    // 開始を受け付けたあとは、応答を待つ側が切れても記録まで終える。
    tokio::spawn(async move {
        let _activity = activity;
        let opened = run(move || shipments.open(request.library_id)).await?;
        let value = serde_json::to_value(&opened).map_err(|_| ApiError::internal())?;
        if let Some(id) = value["shipmentId"].as_str() {
            audit(
                &ctx,
                &headers,
                "ライブラリの受け取りを開始",
                format!("送信 ID {id}"),
            )
            .await;
        }
        Ok(Json(value))
    })
    .await
    .map_err(|_| ApiError::internal())?
}

/// 受け取りの進み具合。
pub(super) async fn status(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_admin(&ctx, &headers)?;
    json(&shipments(&ctx)?.status())
}

/// 指定した送信の公開結果を返す。
pub(super) async fn result(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
    UrlPath(id): UrlPath<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_admin(&ctx, &headers)?;
    let shipments = shipments(&ctx)?;
    let result = run(move || shipments.result(&id)).await?;
    json(&result)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct NeededRequest {
    chunks: Vec<WireChunk>,
}

/// 送ってほしい実体を答える。
pub(super) async fn needed(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
    UrlPath(id): UrlPath<String>,
    ApiJson(request): ApiJson<NeededRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_admin(&ctx, &headers)?;
    let shipments = shipments(&ctx)?;
    let activity = receive_shipment(&ctx).await?;
    let needed = run(move || {
        let _activity = activity;
        shipments.needed(&id, &request.chunks)
    })
    .await?;
    Ok(Json(serde_json::json!({ "needed": needed })))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ChunkQuery {
    length: u64,
}

/// 実体を一つ受け取る（圧縮したまま）。
pub(super) async fn put_chunk(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
    UrlPath((id, chunk)): UrlPath<(String, String)>,
    Query(query): Query<ChunkQuery>,
    body: Bytes,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    let shipments = shipments(&ctx)?;
    let wire = WireChunk {
        id: chunk,
        length: query.length,
    };
    let activity = receive_shipment(&ctx).await?;
    run(move || {
        let _activity = activity;
        shipments.put_chunk(&id, &wire, &body)
    })
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct CommitRequest {
    /// 台帳の写しの部分の並び（部分は実体と同じ口で先に送る）。
    database: ContentFile,
}

/// 受け取りを確定する。棚は別のスレッドで組み、進み具合は `status` で返す。
pub(super) async fn commit(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
    UrlPath(id): UrlPath<String>,
    ApiJson(request): ApiJson<CommitRequest>,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    require_admin(&ctx, &headers)?;
    let shipments = shipments(&ctx)?;
    let detail = format!("送信 ID {id}");
    let activity = receive_shipment(&ctx).await?;
    let status = run(move || {
        let _activity = activity;
        shipments.commit(&id, &request.database)
    })
    .await?;
    audit(&ctx, &headers, "ライブラリの受け取りを確定", detail).await;
    Ok((StatusCode::ACCEPTED, json(&status)?))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CapturesQuery {
    #[serde(default)]
    cursor: String,
}

/// サーバーで保存したもののうち、デスクトップ版がまだ受け取っていないもの。
pub(super) async fn captures(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
    Query(query): Query<CapturesQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_admin(&ctx, &headers)?;
    let epoch = ctx
        .reader_shelf
        .get()
        .ok_or_else(ApiError::not_found)?
        .sync_epoch();
    let shipments = shipments(&ctx)?;
    json(&run(move || shipments.captures(epoch, &query.cursor)).await?)
}

/// 渡しているものの実体を一つ、圧縮したまま返す。
pub(super) async fn capture_chunk(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
    UrlPath((id, chunk)): UrlPath<(String, String)>,
) -> Result<Vec<u8>, ApiError> {
    require_admin(&ctx, &headers)?;
    let shipments = shipments(&ctx)?;
    run(move || shipments.capture_chunk(&id, &chunk)).await
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReaderRequest {
    read: bool,
}

/// 解除した端末の、棚を読む許可も消す（登録はもう使えないので、残っても読めはしない）。
pub(super) async fn forget_reader(ctx: &Ctx, device: String) {
    let (Some(shelf), Some(paths)) = (ctx.reader_shelf.get().cloned(), ctx.paths.get().cloned())
    else {
        return;
    };
    let forgotten = tokio::task::spawn_blocking(move || {
        shipment::set_reader(&paths, &device, false, |subject| {
            shelf.allow_reader(&device, subject)
        })
    })
    .await;
    if !matches!(forgotten, Ok(Ok(()))) {
        log::warn!("解除した端末の、ライブラリを読む許可を消せません");
    }
}

/// 携帯に棚を読む許可を付け外しする。設定に書き、配っている棚にもすぐ効かせる。
pub(super) async fn set_reader(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
    UrlPath(device): UrlPath<String>,
    ApiJson(request): ApiJson<ReaderRequest>,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    let shelf = ctx.reader_shelf.get().cloned().ok_or(ApiError::new(
        StatusCode::CONFLICT,
        "no_shelf",
        "このサーバーはまだライブラリを配っていません",
    ))?;
    let paths = ctx.paths.get().cloned().ok_or_else(ApiError::not_found)?;
    let store = Arc::clone(&ctx.store);
    let actor = actor(&headers);
    tokio::task::spawn_blocking(move || {
        let name = require_phone(&store, &device)?;
        shipment::set_reader(&paths, &device, request.read, |subject| {
            shelf.allow_reader(&device, subject)
        })
        .map_err(|error| {
            log::error!("ライブラリを読む許可を保存または反映できません: {error}");
            ApiError::internal()
        })?;
        if !request.read {
            // 読めない端末に、保存を頼む許可だけを残さない。
            store
                .allow_saves(&device, false)
                .map_err(|_| ApiError::internal())?;
        }
        note_grant(
            &store,
            actor,
            "ライブラリを読む許可の変更",
            &name,
            request.read,
        );
        Ok(StatusCode::NO_CONTENT)
    })
    .await
    .map_err(|_| ApiError::internal())?
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SavesRequest {
    allow: bool,
}

/// 携帯に作品の保存を頼む許可を付け外しする。棚を読める携帯だけに付けられる。
pub(super) async fn set_saves(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
    UrlPath(device): UrlPath<String>,
    ApiJson(request): ApiJson<SavesRequest>,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    let actor = actor(&headers);
    tokio::task::spawn_blocking(move || {
        let store = &ctx.store;
        let name = require_phone(store, &device)?;
        let reads = ctx
            .reader_shelf
            .get()
            .is_some_and(|shelf| shelf.reads(&device));
        if request.allow && !reads {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "not_reader",
                "先に、この携帯がライブラリを読めるようにしてください",
            ));
        }
        store.allow_saves(&device, request.allow).map_err(|error| {
            log::error!("保存を頼む許可を保存できません: {error}");
            ApiError::internal()
        })?;
        note_grant(store, actor, "保存を頼む許可の変更", &name, request.allow);
        Ok(StatusCode::NO_CONTENT)
    })
    .await
    .map_err(|_| ApiError::internal())?
}

/// 携帯の登録か確かめ、付けた名前を返す。
fn require_phone(store: &ServerStore, device: &str) -> Result<String, ApiError> {
    let found = store
        .list_devices()
        .map_err(|_| ApiError::internal())?
        .into_iter()
        .find(|summary| summary.id == device)
        .ok_or_else(ApiError::not_found)?;
    if found.role != Role::Reader {
        return Err(ApiError::invalid("携帯の登録だけに許可を付けられます"));
    }
    Ok(found.name)
}

fn note_grant(store: &ServerStore, actor: &str, action: &str, name: &str, on: bool) {
    let state = if on { "入" } else { "切" };
    let detail = format!("{name}・{state}");
    store.audit("library", action, actor, None, true, Some(&detail));
}

/// 概要に並べる数。二列でも三列でも端がそろう。
const RECENT_WORKS: usize = 12;

/// 最近保存した作品。まだ棚を受け取っていなければ空。
pub(super) async fn recent_works(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
) -> Result<Json<Vec<RecentWork>>, ApiError> {
    require_admin(&ctx, &headers)?;
    let Some(shelf) = ctx.reader_shelf.get().cloned() else {
        return Ok(Json(Vec::new()));
    };
    tokio::task::spawn_blocking(move || shelf.recent_works(RECENT_WORKS))
        .await
        .map_err(|_| ApiError::internal())?
        .map(Json)
        .map_err(|error| {
            log::error!("最近保存した作品を読めません: {error}");
            ApiError::internal()
        })
}

pub(super) async fn work_cover(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
    UrlPath(work): UrlPath<LibraryId>,
) -> Result<Response, ApiError> {
    require_admin(&ctx, &headers)?;
    let shelf = ctx
        .reader_shelf
        .get()
        .cloned()
        .ok_or_else(ApiError::not_found)?;
    tokio::task::spawn_blocking(move || shelf.admin_cover(work))
        .await
        .map_err(|_| ApiError::internal())?
        .ok_or_else(ApiError::not_found)
}
