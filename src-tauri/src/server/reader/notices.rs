//! 携帯が自分あての知らせを取りに来る口。デスクトップ版は `GET /api/admin/notices` で同じ物を読む。
//!
//! 携帯はアプリを閉じている間も短い間に一度で済ませたいので、棚の UUID を先に聞かなくてよい口にする。
//! どの棚の知らせかは、ほかの応答と同じ見出しで分かる。

use super::{internal, invalid, not_found, ApiError, Context, Principal};
use axum::{
    extract::{Query, State},
    Extension, Json,
};
use piep_mobile_api::MobileNotices;
use std::sync::Arc;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct NoticeQuery {
    after: Option<i64>,
}

pub(super) async fn list(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    query: Result<Query<NoticeQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<MobileNotices>, ApiError> {
    let Query(NoticeQuery { after }) = query.map_err(|_| invalid())?;
    if after.is_some_and(|after| after < 0) {
        return Err(invalid());
    }
    let inbox = ctx.inbox.get().cloned().ok_or_else(not_found)?;
    tokio::task::spawn_blocking(move || inbox.list(Some(&principal.device), after))
        .await
        .map_err(|_| internal())?
        .map(Json)
        .map_err(|error| {
            log::error!("携帯への知らせを読めません: {error}");
            internal()
        })
}
