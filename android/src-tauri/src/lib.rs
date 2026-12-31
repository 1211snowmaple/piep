mod app_update;
mod pc_client;
mod secret_cipher;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .register_asynchronous_uri_scheme_protocol(
            pc_client::cover_protocol::SCHEME,
            pc_client::cover_protocol::handle,
        )
        .setup(|app| {
            #[cfg(mobile)]
            app.handle().plugin(tauri_plugin_barcode_scanner::init())?;
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            #[cfg(target_os = "android")]
            let cipher: std::sync::Arc<dyn secret_cipher::SecretCipher> = {
                app.handle().plugin(secret_cipher::init())?;
                std::sync::Arc::new(
                    app.state::<secret_cipher::KeystoreCipher<tauri::Wry>>()
                        .inner()
                        .clone(),
                )
            };
            #[cfg(not(target_os = "android"))]
            let cipher: std::sync::Arc<dyn secret_cipher::SecretCipher> =
                std::sync::Arc::new(secret_cipher::DevelopmentCipher);
            app.manage(pc_client::PcClientState::new(
                data_dir.join("pc-connection.json"),
                cipher,
            ));
            // 読書の記録と本文の索引は一つの SQLite に置く。
            let records = std::sync::Arc::new(pc_client::device_db::DeviceDb::new(&data_dir));
            app.manage(pc_client::offline::OfflineState::with_db(
                data_dir.join("offline"),
                records.clone(),
            ));
            app.manage(pc_client::shelf_reading::ShelfReadingState::new(
                records.clone(),
            ));
            // Android の `filesDir`。ほかのアプリへ渡せるのは、ここの本だけ（`file_paths.xml`）。
            app.manage(pc_client::epubs::EpubShelf::new(
                data_dir.join("files").join("epub"),
            ));
            app.manage(records);
            app.manage(pc_client::shelf_reader::ShelfReaderState::default());
            let covers = pc_client::cover_protocol::CoverCacheState::new(
                app.path().app_cache_dir()?.join("covers"),
            );
            app.manage(covers);
            // 溜まった画像を数えるのは重い。窓を待たせず、使う側は索引の鍵で待つ。
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                handle
                    .state::<pc_client::cover_protocol::CoverCacheState>()
                    .trim();
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_update::app_update_check,
            app_update::app_update_download,
            app_update::app_update_installed_version,
            pc_client::pc_pair,
            pc_client::pc_connection_status,
            pc_client::pc_disconnect,
            pc_client::shelf::pc_search,
            pc_client::shelf::pc_work,
            pc_client::shelf::pc_work_revision,
            pc_client::shelf::pc_set_favorite,
            pc_client::shelf::pc_entities,
            pc_client::shelf::pc_entity_detail,
            pc_client::shelf::pc_entity_series,
            pc_client::shelf::pc_collections,
            pc_client::shelf::pc_work_collections,
            pc_client::shelf::pc_work_neighbors,
            pc_client::shelf::pc_work_next_reads,
            pc_client::shelf::pc_collection,
            pc_client::shelf::pc_suggest,
            pc_client::shelf::pc_lookup_work,
            pc_client::save_requests::pc_request_saves,
            pc_client::save_requests::pc_withdraw_saves,
            pc_client::save_requests::pc_saved_works,
            pc_client::save_requests::pc_save_requests,
            pc_client::update_check::pc_update_check,
            pc_client::update_check::pc_set_update_schedule,
            pc_client::update_check::pc_update_history,
            pc_client::update_check::pc_start_update_check,
            pc_client::update_check::pc_cancel_update_check,
            pc_client::epubs::pc_epubs,
            pc_client::epubs::pc_order_epub,
            pc_client::epubs::pc_remove_epub,
            pc_client::epubs::pc_download_epub,
            pc_client::epubs::pc_cancel_epub_download,
            pc_client::epubs::epub_downloaded,
            pc_client::epubs::epub_delete,
            pc_client::edits::pc_watch_work,
            pc_client::edits::pc_watch_target,
            pc_client::edits::pc_create_collection,
            pc_client::edits::pc_change_collection,
            pc_client::shelf_reader::pc_open,
            pc_client::shelf_reader::pc_page,
            pc_client::shelf_reading::pc_reading_record,
            pc_client::shelf_reading::pc_reading_sync,
            pc_client::shelf_reading::pc_reading_get,
            pc_client::local_reading::reading_local_get,
            pc_client::local_reading::reading_local_put,
            pc_client::local_reading::reading_local_shelf,
            pc_client::local_reading::reading_local_marks,
            pc_client::offline::offline_list_works,
            pc_client::offline::offline_search_text,
            pc_client::offline::offline_list_issues,
            pc_client::offline::offline_save_shelf_work,
            pc_client::offline::offline_get_page,
            pc_client::offline::offline_get_outline,
            pc_client::offline::offline_get_asset,
            pc_client::offline::offline_delete_work,
            pc_client::offline::offline_delete_corrupt_work,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
