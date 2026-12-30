//! サーバーモードのコマンド。実体は `crate::server::desktop` にある。

use crate::server::desktop::{
    DesktopServer, DesktopServerStatus, Notice, NoticeTarget, PairingDetails,
};
use crate::AppState;
use std::sync::Arc;
use tauri::{Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

fn controller(app: &tauri::AppHandle) -> Result<Arc<DesktopServer>, String> {
    app.try_state::<Arc<DesktopServer>>()
        .map(|state| state.inner().clone())
        .ok_or_else(|| "サーバーの機能を初期化できませんでした".to_string())
}

fn library(app: &tauri::AppHandle) -> Arc<AppState> {
    app.state::<Arc<AppState>>().inner().clone()
}

/// OS の通知に持たせる、押したときの行き先の名前。
const NOTICE_TARGET: &str = "piepNoticeTarget";

/// 届いた知らせを出す。窓を見ている間は画面の中に、ほかの窓を見ている間は OS の通知に。
pub(crate) fn show_notices(app: &tauri::AppHandle, notices: Vec<Notice>) {
    let watching = app
        .get_webview_window("main")
        .and_then(|window| window.is_focused().ok())
        .unwrap_or(false);
    if watching {
        let _ = app.emit("server-notices", notices);
        return;
    }
    for notice in notices {
        let shown = app
            .notification()
            .builder()
            .title(notice.title)
            .body(notice.text)
            .extra(NOTICE_TARGET, notice.target)
            .show();
        if let Err(error) = shown {
            log::warn!("サーバーの知らせを通知に出せません: {error}");
        }
    }
}

/// OS の通知を押したときに、窓を前に出して関係する画面を開く。
pub(crate) fn open_pressed_notices(app: &tauri::AppHandle) {
    let opened = app.clone();
    let registered = app.notification().on_action(move |action| {
        let target = action
            .notification()
            .and_then(|notification| notification.extra().get(NOTICE_TARGET))
            .and_then(|target| serde_json::from_value::<NoticeTarget>(target.clone()).ok());
        // 自動確認など、行き先を持たない通知もここへ来る。
        let Some(target) = target else { return };
        if let Some(window) = opened.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        let _ = opened.emit("server-notice-opened", target);
    });
    if let Err(error) = registered {
        log::warn!("通知を押したときの画面を開けません: {error}");
    }
}

/// 単独サーバーへの接続の、今の状態を返す。
#[tauri::command]
pub async fn server_status(app: tauri::AppHandle) -> Result<DesktopServerStatus, String> {
    Ok(controller(&app)?.status(Some(&library(&app))).await)
}

/// 携帯の登録文字列を、つないでいる単独サーバーで発行する。
#[tauri::command]
pub async fn server_create_reader_pairing(app: tauri::AppHandle) -> Result<PairingDetails, String> {
    controller(&app)?.create_reader_pairing().await
}

/// 単独サーバーの携帯に、棚を読む許可を付け外しする。
#[tauri::command]
pub async fn server_set_remote_shelf_reader(
    app: tauri::AppHandle,
    device_id: String,
    read: bool,
) -> Result<(), String> {
    controller(&app)?
        .set_remote_shelf_reader(&device_id, read)
        .await
}

/// 単独サーバーの携帯に、作品の保存を頼む許可を付け外しする。
#[tauri::command]
pub async fn server_set_remote_save_requests(
    app: tauri::AppHandle,
    device_id: String,
    allow: bool,
) -> Result<(), String> {
    controller(&app)?
        .set_remote_save_requests(&device_id, allow)
        .await
}

/// 定期の更新確認に使う取得元の接続を、単独サーバーに渡す・サーバーから消す。
#[tauri::command]
pub async fn server_set_remote_credentials(
    app: tauri::AppHandle,
    source: String,
    share: bool,
) -> Result<(), String> {
    controller(&app)?
        .set_remote_credentials(&source, share)
        .await
}

/// サーバーの定期の更新確認の設定を変える。
#[tauri::command]
pub async fn server_set_remote_updates(
    app: tauri::AppHandle,
    settings: crate::server::standalone::UpdateSettings,
) -> Result<(), String> {
    controller(&app)?.set_remote_updates(&settings).await
}

/// 予定を待たずに、取得元の新作をサーバーに確かめてもらう。
#[tauri::command]
pub async fn server_run_remote_updates(
    app: tauri::AppHandle,
    source: String,
) -> Result<(), String> {
    controller(&app)?.run_remote_updates(&source).await
}

/// 配信中のライブラリのバックアップを、サーバーに今すぐ作ってもらう。
#[tauri::command]
pub async fn server_back_up_remote(app: tauri::AppHandle) -> Result<(), String> {
    controller(&app)?.back_up_remote().await
}

/// 単独サーバーに登録されている端末の一覧を返す。
#[tauri::command]
pub async fn server_list_remote_devices(
    app: tauri::AppHandle,
) -> Result<Vec<serde_json::Value>, String> {
    controller(&app)?.list_remote_devices().await
}

/// 単独サーバーの版・作品数・索引の進み具合を返す。
#[tauri::command]
pub async fn server_remote_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    controller(&app)?.remote_status().await
}

/// 単独サーバーに、新しい版を確かめて当てるよう頼む。
#[tauri::command]
pub async fn server_update_remote(app: tauri::AppHandle) -> Result<(), String> {
    controller(&app)?.update_remote().await
}

/// 単独サーバーに、新しいバージョンがあるかを確かめてもらう。
#[tauri::command]
pub async fn server_check_remote_update(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    controller(&app)?.check_remote_update().await
}

/// 管理画面へ入る、一度きりのリンクを返す。
#[tauri::command]
pub async fn server_admin_link(app: tauri::AppHandle) -> Result<String, String> {
    controller(&app)?.admin_link().await
}

/// 管理者用の登録文字列で単独サーバーにつなぐ。鍵は資格情報マネージャーに置く。
#[tauri::command]
pub async fn server_connect_remote(
    app: tauri::AppHandle,
    pairing: String,
) -> Result<DesktopServerStatus, String> {
    let server = controller(&app)?;
    let device_name = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "デスクトップ版".into());
    server.connect_remote(&pairing, &device_name).await?;
    Ok(server.status(Some(&library(&app))).await)
}

/// 単独サーバーとのつながりを解除し、手元の鍵を消す。サーバーのライブラリはそのまま残る。
#[tauri::command]
pub async fn server_disconnect_remote(
    app: tauri::AppHandle,
) -> Result<DesktopServerStatus, String> {
    let server = controller(&app)?;
    server.disconnect_remote().await?;
    Ok(server.status(Some(&library(&app))).await)
}

/// 本棚が変わったら自動で送るかどうかを切り替える。
#[tauri::command]
pub async fn server_set_auto_send(
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<DesktopServerStatus, String> {
    let server = controller(&app)?;
    server.set_auto_send(enabled)?;
    Ok(server.status(Some(&library(&app))).await)
}

/// サーバーの知らせを受け取るかどうかを切り替える。
#[tauri::command]
pub async fn server_set_notices(
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<DesktopServerStatus, String> {
    let server = controller(&app)?;
    server.set_notices(enabled)?;
    if enabled {
        // 次の回を待たずに今の位置を受け取り、ここから後の知らせを漏らさない。
        let background = Arc::clone(&server);
        tauri::async_runtime::spawn(async move {
            if let Err(error) = background.check_notices().await {
                log::debug!("サーバーの知らせを受け取れません: {error}");
            }
        });
    }
    Ok(server.status(Some(&library(&app))).await)
}

/// 単独サーバーへの送信を後ろで始める。進み具合は状態で返す。
#[tauri::command]
pub async fn server_send_now(app: tauri::AppHandle) -> Result<DesktopServerStatus, String> {
    let server = controller(&app)?;
    let state = library(&app);
    let background = Arc::clone(&server);
    tauri::async_runtime::spawn(async move {
        if let Err(error) = background.send_once(state).await {
            log::warn!("単独サーバーへの送信に失敗しました: {error}");
        }
    });
    Ok(server.status(Some(&library(&app))).await)
}

/// 送信を止める。送った分はサーバーに残り、次の送信が続きから使う。
#[tauri::command]
pub async fn server_send_stop(app: tauri::AppHandle) -> Result<DesktopServerStatus, String> {
    let server = controller(&app)?;
    server.stop_send();
    Ok(server.status(Some(&library(&app))).await)
}
