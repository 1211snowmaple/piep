pub mod advanced_settings;
/// 保存した応答の解釈・索引・提案の計算。棚のコードから使う（外へは出さない）。
pub(crate) mod analysis;
/// 実データで挙動を確かめる example から触れるように公開している。
pub mod assist;
pub(crate) mod attachment;
mod auth;
pub mod commands;
mod credential_manager;
mod downloader;
pub mod epub;
pub mod fanbox_api;
mod fetch_workdirs;
mod http_body;
/// 元ファイルを保持する新しいライブラリの保管・履歴モデル。
pub mod library;
pub mod library_assist;
pub mod library_collection_edit;
pub mod library_collections;
pub mod library_entity;
pub mod library_entity_list;
pub mod library_epub;
pub mod library_facets;
pub mod library_health;
pub mod library_original_images;
mod library_phone_edits;
pub mod library_search;
pub mod library_suggest;
pub mod library_suggestion_corpus;
pub mod library_suggestions;
pub mod library_view;
pub mod library_work_edit;
mod logging;
pub(crate) mod models;
/// 棚の実物で取り出しを確かめる example から触れるように公開している。
pub mod pdf;
pub mod pixiv_api;
pub(crate) mod resource_budget;
pub(crate) mod search_engine;
pub mod search_suggest;
/// 単独サーバー `piep-server` からも使うので公開している。
pub mod server;
mod smoke_test;
mod source_assets;
mod source_time;
#[cfg(test)]
mod test_root;
mod work_url;

use std::path::Path;
use std::sync::Arc;
use tauri::{Emitter, Manager};

const LIBRARY_LOCK_FILENAME: &str = ".piep-library.lock";
/// 起動時の準備（台帳の更新・後始末）を走らせるスレッドの余裕。既定の 2MB では足りない。
const STARTUP_THREAD_STACK_BYTES: usize = 8 * 1024 * 1024;

/// 1つのライブラリのディレクトリを、プロセス全体で専有する。
///
/// 空のロックファイルは、終了後もわざとディスクに残す。消すと、古い inode を
/// 掴んだプロセスがあるのに、別のプロセスが別の inode を作ってロックできる。
/// OS はこのハンドルが drop されるかプロセスが終わると、助言ロックを解放する。
#[derive(Debug)]
struct LibraryProcessLock {
    _file: std::fs::File,
}

#[derive(Debug, thiserror::Error)]
enum LibraryLockError {
    #[error(
        "このライブラリは、別に開いているpiepが使っています。そちらを閉じてから再試行してください。"
    )]
    AlreadyInUse,
    #[error(
        "ライブラリを開けませんでした。ほかのpiepを閉じ、保存先に書き込めることを確認してから再試行してください。"
    )]
    Unavailable(#[source] std::io::Error),
}

impl LibraryProcessLock {
    fn acquire(app_data: &Path) -> Result<Self, LibraryLockError> {
        let lock_path = app_data.join(LIBRARY_LOCK_FILENAME);
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock_path)
            .map_err(LibraryLockError::Unavailable)?;
        // 助言ロックは Rust 1.89 で標準ライブラリに入った。fs4 を使っていたのは
        // それ以前の名残で、挙動（プロセス終了で解放される排他ロック）は同じ。
        // 「別のプロセスが持っている」だけが WouldBlock で、他は本当の入出力失敗。
        match file.try_lock() {
            Ok(()) => Ok(Self { _file: file }),
            Err(std::fs::TryLockError::WouldBlock) => Err(LibraryLockError::AlreadyInUse),
            Err(std::fs::TryLockError::Error(error)) => Err(LibraryLockError::Unavailable(error)),
        }
    }
}

/// アプリ全体で共有される状態。
pub struct AppState {
    /// 起動時に開いた棚。取得ワーカーも同じ口から参照する。
    pub(crate) shelf: Arc<commands::shelf::Shelf>,
    pub(crate) fetch_work_root: std::path::PathBuf,
    /// 書き出しは読みのガードを、ライブラリを変える操作は書きのガードを持つ。
    /// これでバックアップは、DB とファイルが揃った1世代になる。
    pub library_gate: Arc<tokio::sync::RwLock<()>>,
    // これは最後に置く。構造体のフィールドは宣言の順に drop されるので、
    // ライブラリとその worker が無くなってからプロセスの専有が解ける。
    _library_process_lock: Option<LibraryProcessLock>,
}

impl AppState {
    pub fn new(shelf: Arc<commands::shelf::Shelf>, fetch_work_root: std::path::PathBuf) -> Self {
        Self {
            shelf,
            fetch_work_root,
            library_gate: Arc::new(tokio::sync::RwLock::new(())),
            _library_process_lock: None,
        }
    }

    fn new_with_library_lock(
        shelf: Arc<commands::shelf::Shelf>,
        fetch_work_root: std::path::PathBuf,
        library_process_lock: LibraryProcessLock,
    ) -> Self {
        Self {
            _library_process_lock: Some(library_process_lock),
            ..Self::new(shelf, fetch_work_root)
        }
    }
}

/// 棚を開いて、コマンドが使う状態を登録する。メインスレッドの外で走る。
///
/// 終わるまで画面は他のコマンドを呼ばない（`startup_wait_for_library`）。
fn prepare_library(
    app: &tauri::AppHandle,
    app_data: &Path,
    library_process_lock: LibraryProcessLock,
) -> Result<(), String> {
    let fetch_work_root = app_data.join("fetch-workdirs");
    if let Err(error) = fetch_workdirs::sweep(&fetch_work_root) {
        log::warn!("取得の作業領域を回収できません: {error}");
    }
    // 埋め込みモデルの置き場は、開く前に決めておく。既定は起動した場所
    // なので、決めないと起動場所ごとに 465MB を落として置き去りにする。
    search_engine::semantic_index::set_model_cache_dir(app_data);

    // 添付 PDF を読むための pdfium。配布物では実行ファイルの隣に配られる
    // （`tauri.conf.json` の `bundle.resources`）。見つからなくても起動は
    // 止めない。**止めると、添付を持たない作品まで開けなくなる。**
    match app.path().resolve(
        "vendor/pdfium/pdfium.dll",
        tauri::path::BaseDirectory::Resource,
    ) {
        // `resolve` は道を組み立てるだけで、在るかどうかは見ない。
        // **同梱から漏れても、添付 PDF を開くまで誰も気づかない。**
        // 起動時に一度だけ確かめて、記録に残す。
        Ok(path) if path.is_file() => pdf::set_library_path(path),
        Ok(path) => log::warn!(
            "pdfium が同梱されていない。添付 PDF の本文は取り込めない: {}",
            path.display()
        ),
        Err(error) => log::warn!("pdfium の置き場所を決められない: {error}"),
    }

    let shelf = app.state::<Arc<commands::shelf::Shelf>>().inner().clone();
    commands::shelf::open_for_startup(Arc::clone(&shelf), app_data)?;
    let state = Arc::new(AppState::new_with_library_lock(
        shelf,
        fetch_work_root,
        library_process_lock,
    ));
    if let Err(e) = state.jobs().recover_update_jobs_on_startup() {
        log::warn!("Failed to recover update jobs: {}", e);
    }
    // 終わったジョブは放っておくと溜まり続ける。起動時に一度だけ整理する。
    match state.jobs().prune_update_jobs(
        advanced_settings::keep_update_jobs(),
        advanced_settings::keep_update_job_days(),
    ) {
        Ok(removed) if removed > 0 => log::info!("古い更新ジョブを{removed}件整理しました"),
        Ok(_) => {}
        Err(e) => log::warn!("Failed to prune update jobs: {}", e),
    }

    // デフォルトEPUBテンプレートの初期化
    let templates_dir = app_data.join("templates");
    std::fs::create_dir_all(&templates_dir)
        .map_err(|e| format!("Failed to create templates dir: {e}"))?;
    let tm = epub::template::TemplateManager::new(templates_dir);
    if let Err(e) = tm.initialize_defaults() {
        log::warn!("デフォルトテンプレートの初期化に失敗: {}", e);
    }

    // サーバーの機能が使えなくても、手元の本棚は開ける。
    match server::desktop::DesktopServer::new(app_data) {
        Ok(desktop_server) => {
            let desktop_server = Arc::new(desktop_server);
            let events = app.clone();
            desktop_server.set_favorites_listener(Arc::new(move || {
                let _ = events.emit("favorites-changed", ());
            }));
            let notices = app.clone();
            desktop_server.set_notice_listener(Arc::new(move |items| {
                commands::server::show_notices(&notices, items);
            }));
            commands::server::open_pressed_notices(app);
            desktop_server.start_background(Arc::clone(&state));
            app.manage(desktop_server);
        }
        Err(e) => log::error!("サーバーの機能を初期化できません: {e}"),
    }
    app.manage(state);
    Ok(())
}

// ============================================================
// アプリ起動
// ============================================================

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() -> tauri::Result<()> {
    // プラグインや WebView がアプリのパスを解決する前に identifier を決める。
    let mut context = tauri::generate_context!();
    let smoke_run_id = std::env::var(smoke_test::RUN_ID_ENV).ok();
    smoke_test::configure(context.config_mut(), smoke_run_id.as_deref())?;
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        // 自動確認は画面を開いていないときにも走る。結果は OS の通知で届ける。
        .plugin(tauri_plugin_notification::init())
        // アプリ本体の更新。作品の更新確認とは別物で、こちらは piep 自身の版を
        // 上げる。入れ替えたあとはインストーラーが新しい版を開く。
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(commands::startup::StartupGate::default())
        .manage(commands::startup::WindowSchemeFile::default())
        .manage(Arc::new(commands::shelf::Shelf::default()))
        // 棚の画像（評価文書 4.1 の 2）。開いていなければ 503。
        .register_asynchronous_uri_scheme_protocol(
            commands::shelf::URI_SCHEME,
            |context, request, responder| {
                let state =
                    Arc::clone(&context.app_handle().state::<Arc<commands::shelf::Shelf>>());
                let path = request.uri().path().to_owned();
                tauri::async_runtime::spawn_blocking(move || {
                    responder.respond(commands::shelf::respond(&state, &path));
                });
            },
        )
        .setup(|app| {
            let app_data = app
                .path()
                .app_data_dir()
                .map_err(|e| std::io::Error::other(format!("Failed to get app data dir: {e}")))?;

            std::fs::create_dir_all(&app_data).map_err(|e| {
                std::io::Error::other(format!("Failed to create app data dir: {e}"))
            })?;

            // 記録の行き先を、他の何よりも先に決める。ここから下の初期化は
            // どれも失敗しうるのに、失敗したことがどこにも残らなかった。
            logging::install(&app_data);

            // このプロセスが SQLite・復元の回復・検索の付属ファイル・ダウンロードした
            // ファイルを開く前に、ライブラリ全体を確保する。
            let library_process_lock = LibraryProcessLock::acquire(&app_data)
                .map_err(|e| std::io::Error::other(e.to_string()))?;

            // 窓は設定から自動で作らせない（`create: false`）。作られた時点で色が
            // 決まるので、前回の配色を読んでから自分で作る。
            let window_config = app
                .config()
                .app
                .windows
                .first()
                .cloned()
                .ok_or_else(|| std::io::Error::other("Main window is not configured"))?;
            tauri::WebviewWindowBuilder::from_config(app.handle(), &window_config)?
                .background_color(commands::startup::window_background(&app_data))
                .build()?;

            // ここから先は棚の規模に比例して時間がかかる。`setup` はメインスレッド
            // なので、ここで待つと窓が固まり、Windows が「応答なし」を付ける。
            let handle = app.handle().clone();
            std::thread::Builder::new()
                .name("piep-startup".into())
                .stack_size(STARTUP_THREAD_STACK_BYTES)
                .spawn(move || {
                    let started = std::time::Instant::now();
                    let result = prepare_library(&handle, &app_data, library_process_lock);
                    match &result {
                        Ok(()) => log::info!(
                            "ライブラリの準備が終わりました: {} ms",
                            started.elapsed().as_millis()
                        ),
                        Err(error) => log::error!("ライブラリを開けません: {error}"),
                    }
                    handle
                        .state::<commands::startup::StartupGate>()
                        .finish(result);
                })?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // 起動 (commands::startup)
            commands::startup::startup_wait_for_library,
            commands::startup::startup_restart,
            commands::startup::startup_remember_color_scheme,
            // 詳細設定 (commands::settings)
            commands::settings::settings_advanced_get,
            commands::settings::settings_advanced_save,
            // 棚の読み取り (commands::shelf)
            commands::shelf::shelf_status,
            commands::shelf::shelf_set_user_state,
            commands::shelf::shelf_remove_work,
            commands::shelf::shelf_edit_collection,
            commands::shelf::shelf_editor,
            commands::shelf::shelf_editor_source,
            commands::shelf::shelf_edit_history,
            commands::shelf::shelf_compare_edit,
            commands::shelf::shelf_save_editor,
            commands::shelf::shelf_edit_pointer,
            commands::shelf::shelf_import_edit_image,
            commands::shelf::shelf_reading_position,
            commands::shelf::shelf_set_reading_position,
            commands::shelf::shelf_clear_reading_positions,
            commands::shelf::shelf_search,
            commands::shelf::shelf_decorations,
            commands::shelf::shelf_work,
            commands::shelf::shelf_content,
            commands::shelf::shelf_outline,
            commands::shelf::shelf_search_content,
            commands::shelf::shelf_neighbors,
            commands::shelf::shelf_continue_reading,
            commands::shelf::shelf_group_reading,
            commands::shelf::shelf_next_reads,
            commands::shelf::shelf_media,
            commands::shelf::shelf_render_pdf_page,
            commands::shelf::shelf_entity,
            commands::shelf::shelf_entity_tags,
            commands::shelf::shelf_search_suggest,
            commands::shelf::shelf_person_series,
            commands::shelf::shelf_entity_original,
            commands::shelf::shelf_entities,
            commands::shelf::shelf_entity_collections,
            commands::shelf::shelf_work_collections,
            // 棚の数と手入れ (commands::library_health)
            commands::library_health::shelf_search_index_status,
            commands::library_health::shelf_dashboard,
            commands::library_health::shelf_counts,
            commands::library_health::shelf_diagnostics,
            commands::library_health::shelf_maintain,
            commands::library_health::shelf_optimize_search_index,
            commands::library_health::shelf_verify,
            commands::library_health::shelf_reclaim,
            commands::library_health::shelf_filter_facets,
            commands::library_health::shelf_search_filter_facets,
            commands::library_health::shelf_find_work,
            commands::shelf::shelf_collections,
            commands::shelf::shelf_collection,
            commands::shelf::shelf_revision_snapshot,
            commands::shelf::shelf_original,
            // サーバーモード (commands::server)
            commands::server::server_status,
            commands::server::server_create_reader_pairing,
            commands::server::server_list_remote_devices,
            commands::server::server_set_remote_credentials,
            commands::server::server_set_remote_updates,
            commands::server::server_run_remote_updates,
            commands::server::server_back_up_remote,
            commands::server::server_set_remote_shelf_reader,
            commands::server::server_set_remote_save_requests,
            commands::server::server_remote_status,
            commands::server::server_update_remote,
            commands::server::server_check_remote_update,
            commands::server::server_admin_link,
            commands::server::server_connect_remote,
            commands::server::server_disconnect_remote,
            commands::server::server_set_auto_send,
            commands::server::server_set_notices,
            commands::server::server_send_now,
            commands::server::server_send_stop,
            // 認証 (commands::auth)
            commands::auth::connection_status,
            commands::auth::login_pixiv_webview,
            commands::auth::connect_pixiv_token,
            commands::auth::login_fanbox_webview,
            commands::auth::connect_fanbox_session,
            commands::auth::disconnect_account,
            commands::auth::clear_unreadable_accounts,
            commands::auth::activate_account,
            // ブラウザ (commands::browser)
            commands::browser::open_embedded_browser,
            commands::browser::set_embedded_browser_bounds,
            commands::browser::set_embedded_browser_visible,
            commands::browser::navigate_embedded_browser,
            commands::browser::get_embedded_browser_url,
            commands::browser::read_browser_page_work_candidates,
            commands::browser::read_browser_page_user_candidates,
            commands::browser::destroy_embedded_browser,
            commands::browser::go_back_embedded_browser,
            commands::browser::go_forward_embedded_browser,
            commands::browser::reload_embedded_browser,
            commands::browser::open_standalone_browser,
            commands::browser::close_standalone_browser,
            commands::browser::get_standalone_browser_url,
            // データ取得 (commands::downloader)
            commands::downloader::fetch_pixiv_novel_by_url,
            commands::downloader::fetch_pixiv_series_novels,
            commands::downloader::fetch_pixiv_user_novels,
            commands::downloader::fetch_fanbox_post,
            commands::downloader::fetch_fanbox_creator_posts,
            // DB検索・閲覧 (commands::library)
            commands::library::search_rebuild_index,
            commands::library::search_set_semantic_enabled,
            commands::library::search_cancel_rebuild_index,
            commands::library::list_saved_searches,
            commands::library::upsert_saved_search,
            commands::library::delete_saved_search,
            commands::library::sweep_collection_candidates,
            commands::library::suggest_collection_additions,
            commands::library::dismiss_swept_suggestions,
            commands::library::propose_collection_names,
            commands::library::name_collection_with_model,
            // モデルに手伝ってもらう仕事。どれも押したときだけ動く。
            commands::assist::assist_discover_engines,
            commands::assist::assist_runtime_profile,
            commands::assist::assist_proofread,
            commands::assist::shelf_assist_related_tags,
            commands::assist::shelf_assist_accept_related_tags,
            commands::assist::shelf_assist_remove_related_tag,
            commands::assist::shelf_assist_suggest_tags,
            commands::assist::shelf_assist_accept_tags,
            commands::assist::shelf_assist_work_tags,
            commands::assist::shelf_assist_remove_tag,
            commands::assist::shelf_assist_interpret_search,
            commands::assist::shelf_assist_describe_author,
            commands::assist::shelf_assist_propose_splits,
            commands::assist::shelf_assist_summarize_work,
            commands::assist::shelf_assist_recap_previous,
            commands::assist::shelf_assist_load_note,
            commands::assist::shelf_assist_delete_note,
            commands::library::try_naming_engine,
            commands::library::name_collection_suggestion,
            commands::library::generate_collection_suggestion,
            commands::library::list_collection_suggestions,
            commands::library::accept_collection_suggestion,
            commands::library::reject_collection_suggestion,
            commands::library::restore_collection_suggestion,
            commands::library::save_collection_suggestion_review,
            commands::library::get_search_index_status,
            // バージョン管理・更新監視 (commands::library)
            commands::library::upsert_update_target,
            commands::library::get_update_target,
            commands::library::list_update_targets,
            commands::library::set_update_target_enabled,
            commands::library::delete_update_target,
            commands::library::list_watch_groups,
            commands::library::create_watch_group,
            commands::library::rename_watch_group,
            commands::library::delete_watch_group,
            commands::library::set_watch_group_members,
            commands::library::refresh_entity_profile,
            commands::library::get_entity_profile_repair_status,
            commands::library::repair_incomplete_entity_profiles,
            commands::library::cancel_entity_profile_repair,
            commands::original_images::shelf_original_image_status,
            commands::backup::shelf_backup,
            commands::backup::shelf_export_entity_archive,
            commands::backup::shelf_import_archive,
            commands::reimport::shelf_reimport_folders,
            commands::backup::shelf_inspect_backup,
            commands::backup::shelf_schedule_restore,
            commands::backup::shelf_restore_state,
            commands::backup::shelf_cancel_restore,
            commands::original_images::shelf_upgrade_images_to_original,
            commands::original_images::cancel_original_image_upgrade,
            // 更新ジョブ (commands::update_jobs)
            commands::update_jobs::start_update_job,
            commands::update_jobs::start_save_job,
            commands::update_jobs::list_update_job_item_states,
            commands::update_jobs::list_update_job_held_item_states,
            commands::update_jobs::pause_update_job,
            commands::update_jobs::resume_update_job,
            commands::update_jobs::cancel_update_job,
            commands::update_jobs::get_update_job,
            commands::update_jobs::list_update_jobs,
            commands::update_jobs::save_update_job_candidates,
            commands::update_jobs::clear_update_job,
            commands::update_jobs::clear_finished_update_jobs,
            commands::update_jobs::dismiss_update_candidate,
            commands::update_jobs::list_deferred_update_candidates,
            commands::update_jobs::count_saved_deferred_update_candidates,
            commands::update_jobs::start_incomplete_save_repair,
            commands::update_jobs::recheck_deferred_update_candidates,
            commands::update_jobs::count_dismissed_update_candidates,
            commands::update_jobs::list_pending_revisions,
            commands::update_jobs::preview_pending_revision,
            commands::update_jobs::restore_dismissed_update_candidates,
            // EPUB エクスポート (commands::epub)
            commands::epub::export_epub_batch,
            commands::epub::cancel_epub_export,
            commands::epub::export_collection_epub,
            commands::epub::list_epub_templates,
            commands::epub::get_template_files,
            commands::epub::read_template_file,
            commands::epub::save_template_file,
            commands::epub::reset_template_file,
            commands::epub::create_epub_template,
            commands::epub::rename_epub_template,
            commands::epub::delete_epub_template,
            commands::epub::save_template_settings,
            commands::epub::list_template_file_kinds,
            commands::epub::preview_epub_template,
            commands::shell::open_managed_path,
        ])
        .run(context)
}

#[cfg(test)]
mod library_lock_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    const CHILD_DIR_ENV: &str = "PIEP_TEST_LIBRARY_LOCK_CHILD_DIR";
    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TestDirectory(std::path::PathBuf);

    impl TestDirectory {
        fn new(label: &str) -> Self {
            let sequence = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "piep-library-lock-{label}-{}-{sequence}",
                std::process::id()
            ));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_second_handle_is_rejected_without_exposing_the_library_path() {
        let directory = TestDirectory::new("secret-library-name");
        let first = LibraryProcessLock::acquire(&directory.0).unwrap();
        let error = LibraryProcessLock::acquire(&directory.0).unwrap_err();

        assert!(matches!(error, LibraryLockError::AlreadyInUse));
        let displayed = error.to_string();
        assert!(displayed.contains("別に開いているpiep"));
        assert!(displayed.contains("閉じてから再試行"));
        assert!(!displayed.contains("secret-library-name"));
        assert!(!displayed.contains(&directory.0.display().to_string()));

        let unavailable = LibraryLockError::Unavailable(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "secret-path-from-the-os",
        ));
        let unavailable_display = unavailable.to_string();
        assert!(unavailable_display.contains("保存先に書き込めることを確認"));
        assert!(!unavailable_display.contains("secret-path-from-the-os"));

        drop(first);
        LibraryProcessLock::acquire(&directory.0).unwrap();
    }

    #[test]
    fn library_lock_child_process() {
        let Some(directory) = std::env::var_os(CHILD_DIR_ENV) else {
            return;
        };
        let directory = std::path::PathBuf::from(directory);
        let _lock = LibraryProcessLock::acquire(&directory).unwrap();
        std::fs::write(directory.join("child-acquired"), b"locked").unwrap();
        std::process::abort();
    }

    #[test]
    fn an_aborted_process_releases_the_library_lock() {
        let directory = TestDirectory::new("crash-release");
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("--exact")
            .arg("library_lock_tests::library_lock_child_process")
            .arg("--nocapture")
            .env(CHILD_DIR_ENV, &directory.0)
            .output()
            .unwrap();

        assert!(!output.status.success(), "child was expected to abort");
        assert!(
            directory.0.join("child-acquired").is_file(),
            "child did not acquire the lock before aborting; stdout: {}; stderr: {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        LibraryProcessLock::acquire(&directory.0).unwrap();
    }
}
