//! 実行キューの排他・復旧・保存結果の所属を確かめる。
use super::*;
use crate::library::WorkSave;

struct Temp(std::path::PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        assert_eq!(self.0.parent(), Some(std::env::temp_dir().as_path()));
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn fixture() -> (Temp, AppState, Arc<Library>) {
    let root = std::env::temp_dir().join(format!("piep-execution-{}", LibraryId::now_v7()));
    std::fs::create_dir_all(&root).unwrap();
    let library = Arc::new(Library::create(&root.join("shelf")).unwrap());
    let state = AppState::new(
        Arc::new(crate::commands::shelf::Shelf::with_test_library(
            library.clone(),
        )),
        root.join("fetch-workdirs"),
    );
    (Temp(root), state, library)
}
fn request() -> StartUpdateJobRequest {
    StartUpdateJobRequest {
        scope: "all".into(),
        mode: "check_only".into(),
        work_ids: None,
        target_ids: None,
        watch_saved: Some(true),
        new_works_only: Some(true),
        adhoc_targets: None,
    }
}
fn item(key: &str, kind: &str, status: &str) -> UpdateJobItemInput {
    UpdateJobItemInput {item_type:kind.into(),source:Some("pixiv".into()),source_id:Some(key.into()),target_type:Some("work".into()),title:format!("当時の題名 {key}"),payload_json:" { \"unknown\":9007199254740993, \"decimal\":1.2300, \"originalData\":{\"user\":{\"name\":\"当時の作者\"},\"text\":\"入力の原本\"} } ".into(),status:status.into()}
}
fn id() -> String {
    LibraryId::now_v7().to_string()
}

#[test]
fn job_start_and_active_query_agree_for_every_status() {
    for (status, active) in [
        ("queued", true),
        ("running", true),
        ("canceling", true),
        ("paused", false),
        ("auth_required", false),
        ("canceled", false),
        ("completed", false),
        ("failed", false),
    ] {
        let (_temp, state, _library) = fixture();
        let jobs = state.jobs();
        let existing = id();
        jobs.create_update_job_if_idle(&existing, &request(), &[])
            .unwrap();
        jobs.set_update_job_status(&existing, status, None).unwrap();

        assert_eq!(jobs.has_active_update_job().unwrap(), active, "{status}");
        let started = jobs.create_update_job_if_idle(&id(), &request(), &[]);
        if active {
            assert_eq!(
                started.unwrap_err(),
                "別の更新または保存ジョブが進行中です",
                "{status}"
            );
        } else {
            started.unwrap();
        }
    }
}

#[test]
#[ignore = "開発版で実行キューを確認する合成棚を一時フォルダーに残す（--ignored --nocapture で実行し QUEUE_FIXTURE を開く）"]
fn queue_fixture() {
    let (temp, state, library) = fixture();
    let work = save(&library, "1");
    let job = id();
    state
        .jobs()
        .create_update_job_if_idle(
            &job,
            &request(),
            &[
                item("1", "candidate", "queued"),
                item("2", "candidate", "queued"),
            ],
        )
        .unwrap();
    let first = state.jobs().next_update_job_item(&job).unwrap().unwrap();
    state
        .jobs()
        .complete_saved_item(first.id, "saved", None, Some(work))
        .unwrap();
    state.jobs().next_update_job_item(&job).unwrap().unwrap();
    state
        .jobs()
        .append_update_job_log(&job, "warn", "確認用の中断記録。次の作品から続けられます")
        .unwrap();
    library.verify().unwrap();
    println!("QUEUE_ROOT={}", temp.0.display());
    println!("QUEUE_FIXTURE={}", library.root().display());
    println!("QUEUE_JOB={job}");
    std::mem::forget(temp);
}
fn save(library: &Library, key: &str) -> LibraryId {
    library.save_work(WorkSave{request:LibraryId::now_v7(),provider:"pixiv",key,route:"test",data:&serde_json::json!({"detail":{"title":"現在の題","user":{"id":77,"name":"現在の作者"}},"text":"本文"}),assets:vec![]}).unwrap().entity_id
}

fn incomplete_save_repair_job(state: &AppState, library: &Library) -> String {
    for key in ["1", "2"] {
        save(library, key);
        library
            .record_discovery(
                LibraryId::now_v7(),
                crate::library::DiscoveryInput {
                    provider: "pixiv",
                    key,
                    kind: "revision",
                    title: "作品",
                    payload: r#"{"holdKind":"incomplete","holdReason":"挿絵がありません"}"#,
                    target_type: Some("work"),
                },
                true,
            )
            .unwrap();
    }
    let items = super::super::update_jobs::incomplete_save_repair_items(library, 50, 2).unwrap();
    let job = id();
    state
        .jobs()
        .create_update_job_if_idle(&job, &request(), &items)
        .unwrap();
    job
}

#[test]
fn a_canceled_repair_job_does_not_count_unstarted_items() {
    let (_temp, state, library) = fixture();
    let job = incomplete_save_repair_job(&state, &library);
    let mut claimed = state.jobs().next_update_job_item(&job).unwrap().unwrap();
    // 項目を受け取った直後、通信の前に中止した場合も数えない。
    state
        .jobs()
        .set_update_job_status(&job, "canceling", None)
        .unwrap();
    assert_eq!(
        state
            .jobs()
            .begin_incomplete_save_repair(&mut claimed)
            .unwrap_err(),
        "補完の取得前にジョブが停止しました"
    );
    assert!(state.jobs().next_update_job_item(&job).unwrap().is_none());
    assert_eq!(library.incomplete_save_repairs(50, 2).unwrap().len(), 2);
}

#[test]
fn a_repair_job_counts_its_own_attempt_and_does_not_count_it_again_on_resume() {
    let (_temp, state, library) = fixture();
    let job = incomplete_save_repair_job(&state, &library);
    assert_eq!(library.incomplete_save_repairs(50, 2).unwrap().len(), 2);
    let mut claimed = state.jobs().next_update_job_item(&job).unwrap().unwrap();
    assert!(state
        .jobs()
        .begin_incomplete_save_repair(&mut claimed)
        .unwrap());
    let eligible = library.incomplete_save_repairs(50, 2).unwrap();
    assert_eq!(eligible.len(), 1);
    assert_ne!(Some(eligible[0].0.as_str()), claimed.source_id.as_deref());

    state.jobs().prepare_update_job_resume(&job, false).unwrap();
    let mut resumed = state.jobs().next_update_job_item(&job).unwrap().unwrap();
    assert_eq!(resumed.id, claimed.id);
    assert!(state
        .jobs()
        .begin_incomplete_save_repair(&mut resumed)
        .unwrap());
    assert_eq!(library.incomplete_save_repairs(50, 3).unwrap().len(), 2);
}

#[test]
fn skipping_a_paused_check_keeps_the_other_items_and_can_be_retried() {
    let (_temp, state, _library) = fixture();
    let jobs = state.jobs();
    let job = id();
    jobs.create_update_job_if_idle(
        &job,
        &request(),
        &[item("1", "target", "queued"), item("2", "target", "queued")],
    )
    .unwrap();
    let stopped = jobs.next_update_job_item(&job).unwrap().unwrap();
    jobs.complete_update_job_item(stopped.id, "queued", Some("一覧を確認できません"))
        .unwrap();
    jobs.set_update_job_status(&job, "auth_required", None)
        .unwrap();
    assert!(jobs
        .update_job_snapshot(&job)
        .unwrap()
        .skippable_item
        .is_none());
    assert!(jobs
        .skip_update_job_item_and_resume(&job, stopped.id)
        .is_err());

    jobs.set_update_job_status(&job, "paused", None).unwrap();
    let offered = jobs
        .update_job_snapshot(&job)
        .unwrap()
        .skippable_item
        .unwrap();
    assert_eq!(offered.id, stopped.id);
    assert_eq!(offered.title, stopped.title);
    assert!(jobs
        .skip_update_job_item_and_resume(&job, stopped.id + 1)
        .is_err());
    jobs.skip_update_job_item_and_resume(&job, stopped.id)
        .unwrap();
    assert!(jobs
        .skip_update_job_item_and_resume(&job, stopped.id)
        .is_err());
    let resumed = jobs.update_job_snapshot(&job).unwrap();
    assert_eq!(resumed.status, "queued");
    assert!(resumed.skippable_item.is_none());
    assert_eq!((resumed.processed, resumed.error_count), (1, 1));
    assert!(resumed
        .logs
        .iter()
        .any(|log| log.message.contains("スキップ")));

    let next = jobs.next_update_job_item(&job).unwrap().unwrap();
    assert_eq!(next.source_id.as_deref(), Some("2"));
    jobs.complete_update_job_item(next.id, "done", None)
        .unwrap();
    jobs.set_update_job_status(&job, "failed", None).unwrap();
    jobs.resume_update_job_if_idle(&job, true).unwrap();
    assert_eq!(
        jobs.next_update_job_item(&job).unwrap().unwrap().id,
        stopped.id
    );
}

#[test]
fn queue_preserves_exact_inputs_stop_resume_and_recovery() {
    let (_temp, state, library) = fixture();
    let job = id();
    let input = item("1", "work", "queued");
    state
        .jobs()
        .create_update_job_if_idle(
            &job,
            &request(),
            &[input.clone(), item("2", "candidate", "queued")],
        )
        .unwrap();
    assert_eq!(
        library
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT typeof(id),length(id) FROM execution_jobs",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            )
            .unwrap(),
        ("blob".into(), 16)
    );
    assert_eq!(state.jobs().list_update_jobs().unwrap().len(), 1);
    assert!(state.jobs().update_job_watch_saved(&job).unwrap());
    assert!(state.jobs().update_job_new_works_only(&job).unwrap());
    assert!(state
        .jobs()
        .create_update_job_if_idle(&id(), &request(), &[])
        .is_err());
    let first = state.jobs().next_update_job_item(&job).unwrap().unwrap();
    assert_eq!(first.source_id.as_deref(), Some("1"));
    assert_eq!(first.payload_json, input.payload_json);
    state
        .jobs()
        .set_update_job_status(&job, "paused", None)
        .unwrap();
    assert!(state.jobs().next_update_job_item(&job).unwrap().is_none());
    assert!(!state
        .jobs()
        .transition_update_job_status(&job, "running", "completed", None)
        .unwrap());
    state.jobs().prepare_update_job_resume(&job, false).unwrap();
    state.jobs().resume_update_job_if_idle(&job, false).unwrap();
    assert_eq!(
        state.jobs().next_update_job_item(&job).unwrap().unwrap().id,
        first.id
    );
    state.jobs().recover_update_jobs_on_startup().unwrap();
    assert_eq!(
        state.jobs().update_job_status_value(&job).unwrap(),
        "paused"
    );
    assert!(state.jobs().next_update_job_item(&job).unwrap().is_none());
    state.jobs().resume_update_job_if_idle(&job, false).unwrap();
    assert_eq!(
        state.jobs().next_update_job_item(&job).unwrap().unwrap().id,
        first.id
    );
    state
        .jobs()
        .complete_update_job_item(first.id, "failed", Some("当時の失敗"))
        .unwrap();
    state
        .jobs()
        .set_update_job_status(&job, "failed", None)
        .unwrap();
    state.jobs().resume_update_job_if_idle(&job, true).unwrap();
    assert_eq!(
        state.jobs().next_update_job_item(&job).unwrap().unwrap().id,
        first.id
    );
    assert_eq!(
        state.jobs().update_job_snapshot(&job).unwrap().error_count,
        0
    );
    library.verify().unwrap();
}

/// 画面は作品ごとに軽い差分（数えた列そのまま）を受け取る。一件終えるたびに数が進むこと。
/// ジョブの ID を文字のまま渡して一行も当たらず、まるごと読み直すまで数が止まっていた。
#[test]
fn finishing_an_item_advances_the_counts_the_live_progress_reads() {
    let (_temp, state, _library) = fixture();
    let job = id();
    state
        .jobs()
        .create_update_job_if_idle(
            &job,
            &request(),
            &[item("1", "work", "queued"), item("2", "work", "queued")],
        )
        .unwrap();
    let progress = |state: &AppState| {
        let summary = state
            .jobs()
            .update_job_progress_delta(&job, None)
            .unwrap()
            .summary;
        (summary.processed, summary.saved_count, summary.error_count)
    };
    let first = state.jobs().next_update_job_item(&job).unwrap().unwrap();
    state
        .jobs()
        .complete_update_job_item(first.id, "skipped", None)
        .unwrap();
    assert_eq!(progress(&state), (1, 0, 0));
    let second = state.jobs().next_update_job_item(&job).unwrap().unwrap();
    state
        .jobs()
        .complete_update_job_item(second.id, "failed", Some("取得できません"))
        .unwrap();
    assert_eq!(progress(&state), (2, 0, 1));
}

/// 止めた確認から、選んだ候補だけを保存に回すと、確かめていない作者は「確認済み」に数えない。
/// 探すバーは確かめた所で止まり、確かめずに残した数は記録に出る。
#[test]
fn saving_selected_candidates_does_not_count_unchecked_targets_as_checked() {
    let (_temp, state, _library) = fixture();
    let job = id();
    state
        .jobs()
        .create_update_job_if_idle(
            &job,
            &request(),
            &[
                item("1", "target", "queued"),
                item("2", "target", "queued"),
                item("3", "target", "queued"),
            ],
        )
        .unwrap();
    let first = state.jobs().next_update_job_item(&job).unwrap().unwrap();
    state
        .jobs()
        .complete_update_job_item(first.id, "done", None)
        .unwrap();
    assert!(state
        .jobs()
        .insert_update_job_candidate(&job, &item("9", "candidate", "candidate"))
        .unwrap());
    state
        .jobs()
        .set_update_job_status(&job, "paused", None)
        .unwrap();
    let candidate = state.jobs().update_job_snapshot(&job).unwrap().candidates[0].id;
    assert_eq!(
        state
            .jobs()
            .queue_update_job_candidates(&job, &[candidate])
            .unwrap(),
        1
    );
    let checks = |summary: &UpdateJobSummary| (summary.check_processed, summary.check_total);
    let snapshot = state.jobs().update_job_snapshot(&job).unwrap();
    assert_eq!((snapshot.check_processed, snapshot.check_total), (1, 1));
    assert_eq!(
        checks(
            &state
                .jobs()
                .update_job_progress_delta(&job, None)
                .unwrap()
                .summary
        ),
        (1, 1)
    );
    assert_eq!(checks(&state.jobs().list_update_jobs().unwrap()[0]), (1, 1));
    assert!(snapshot
        .logs
        .iter()
        .any(|log| log.message.contains("確かめていない2件")));
    let unchecked = state
        .jobs()
        .list_update_job_item_states(&job)
        .unwrap()
        .into_iter()
        // 要約の SQL に書いた印と同じ文字列であること（違えば上の数が合わない）。
        .filter(|item| {
            item.error.as_deref() == Some("選んだ候補の保存に移ったため、確かめていません")
        })
        .count();
    assert_eq!(unchecked, 2);
}

#[test]
fn results_belong_to_the_work_and_survive_backup() {
    let (temp, state, library) = fixture();
    let work = save(&library, "1");
    let wrong = save(&library, "2");
    let job = id();
    state
        .jobs()
        .create_update_job_if_idle(&job, &request(), &[item("1", "candidate", "queued")])
        .unwrap();
    let claimed = state.jobs().next_update_job_item(&job).unwrap().unwrap();
    assert!(state
        .jobs()
        .complete_saved_item(claimed.id, "saved", None, Some(wrong))
        .is_err());
    assert_eq!(
        state.jobs().update_job_snapshot(&job).unwrap().saved_count,
        0
    );
    state
        .jobs()
        .complete_saved_item(claimed.id, "saved", None, Some(work))
        .unwrap();
    let snapshot = state.jobs().update_job_snapshot(&job).unwrap();
    assert_eq!(
        (snapshot.totals, snapshot.processed, snapshot.saved_count),
        (1, 1, 1)
    );
    assert_eq!(snapshot.candidates[0].work_id, Some(work));
    assert_eq!(
        state.jobs().list_update_job_item_states(&job).unwrap()[0].work_id,
        Some(work)
    );
    state
        .jobs()
        .complete_saved_item(claimed.id, "saved", None, Some(work))
        .unwrap();
    assert_eq!(
        state.jobs().update_job_snapshot(&job).unwrap().saved_count,
        1
    );
    library.backup(&temp.0.join("backup")).unwrap();
    let copy = Library::open(&temp.0.join("backup")).unwrap();
    let queue = Queue {
        library: &copy,
        conn: &copy.conn,
    };
    assert_eq!(
        queue.update_job_snapshot(&job).unwrap().candidates[0].work_id,
        Some(work)
    );
    copy.verify().unwrap();
}

#[test]
fn failed_creation_rolls_back_headers_files_identities_and_items() {
    let (_temp, state, library) = fixture();
    library.conn.lock().unwrap().execute_batch("CREATE TRIGGER refuse_queue_item BEFORE INSERT ON execution_items WHEN NEW.source_id='2' BEGIN SELECT RAISE(ABORT,'injected failure'); END").unwrap();
    assert!(state
        .jobs()
        .create_update_job_if_idle(
            &id(),
            &request(),
            &[item("1", "work", "queued"), item("2", "work", "queued")]
        )
        .is_err());
    let conn = library.conn.lock().unwrap();
    for table in [
        "execution_jobs",
        "execution_items",
        "execution_logs",
        "external_identities",
        "content_files",
    ] {
        assert_eq!(
            conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0,
            "{table}"
        );
    }
}

#[test]
fn concurrent_creation_and_claims_reserve_one_job_and_one_item() {
    let (_temp, state, _library) = fixture();
    let state = Arc::new(state);
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let threads = (0..2)
        .map(|_| {
            let state = state.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                let job = id();
                (
                    job.clone(),
                    state
                        .jobs()
                        .create_update_job_if_idle(&job, &request(), &[item("1", "work", "queued")])
                        .is_ok(),
                )
            })
        })
        .collect::<Vec<_>>();
    let results = threads
        .into_iter()
        .map(|t| t.join().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(results.iter().filter(|(_, ok)| *ok).count(), 1);
    let job = results.into_iter().find(|(_, ok)| *ok).unwrap().0;
    let threads = (0..2)
        .map(|_| {
            let state = state.clone();
            let job = job.clone();
            std::thread::spawn(move || state.jobs().next_update_job_item(&job).unwrap())
        })
        .collect::<Vec<_>>();
    assert_eq!(
        threads
            .into_iter()
            .filter_map(|t| t.join().unwrap())
            .count(),
        1
    );
}

#[test]
fn paging_and_display_use_projections_without_opening_compressed_inputs() {
    let (temp, state, library) = fixture();
    let job = id();
    let items = (0..201)
        .map(|i| item(&i.to_string(), "candidate", "candidate"))
        .collect::<Vec<_>>();
    state
        .jobs()
        .create_update_job_if_idle(&job, &request(), &items)
        .unwrap();
    assert!(!state
        .jobs()
        .insert_update_job_candidate(&job, &items[0])
        .unwrap());
    for i in 0..305 {
        state
            .jobs()
            .append_update_job_log(&job, "info", &format!("記録{i}"))
            .unwrap();
    }
    std::fs::rename(
        library.root().join("objects"),
        temp.0.join("objects-offline"),
    )
    .unwrap();
    let first = state.jobs().update_job_snapshot(&job).unwrap();
    assert_eq!(first.candidates.len(), 200);
    assert_eq!(first.logs.len(), 300);
    assert_eq!(
        first.candidates[0].metadata.author_name.as_deref(),
        Some("当時の作者")
    );
    let next = state
        .jobs()
        .update_job_snapshot_page(&job, first.next_candidate_cursor, first.previous_log_cursor)
        .unwrap();
    assert_eq!(next.candidates.len(), 1);
    assert!(next.next_candidate_cursor.is_none());
    assert_eq!(next.logs.len(), 6);
    assert_eq!(next.logs[1].message, "記録0");
    assert_eq!(
        state
            .jobs()
            .list_update_job_item_states(&job)
            .unwrap()
            .len(),
        201
    );
    assert_eq!(
        state
            .jobs()
            .update_job_progress_delta(&job, None)
            .unwrap()
            .summary
            .candidate_count,
        201
    );
    std::fs::rename(
        temp.0.join("objects-offline"),
        library.root().join("objects"),
    )
    .unwrap();
    library.verify().unwrap();
}

#[test]
fn candidate_selection_is_scoped_and_resume_cannot_race_another_active_job() {
    let (_temp, state, library) = fixture();
    let job = id();
    state
        .jobs()
        .create_update_job_if_idle(
            &job,
            &request(),
            &[
                item("1", "candidate", "candidate"),
                item("2", "work", "queued"),
            ],
        )
        .unwrap();
    state
        .jobs()
        .set_update_job_status(&job, "paused", None)
        .unwrap();
    assert_eq!(
        state
            .jobs()
            .queue_update_job_candidates(&job, &[i64::MAX])
            .unwrap(),
        0
    );
    let selected = state.jobs().update_job_snapshot(&job).unwrap().candidates[0].id;
    assert_eq!(
        state
            .jobs()
            .queue_update_job_candidates(&job, &[selected])
            .unwrap(),
        1
    );
    let other = id();
    state
        .jobs()
        .create_update_job_if_idle(&other, &request(), &[])
        .unwrap();
    assert!(state.jobs().resume_update_job_if_idle(&job, false).is_err());
    state
        .jobs()
        .set_update_job_status(&other, "completed", None)
        .unwrap();
    state.jobs().resume_update_job_if_idle(&job, false).unwrap();
    assert_eq!(
        state.jobs().next_update_job_item(&job).unwrap().unwrap().id,
        selected
    );
    assert!(state.jobs().next_update_job_item(&job).unwrap().is_none());
    assert_eq!(state.jobs().clear_finished_update_jobs().unwrap(), 1);
    assert_eq!(state.jobs().list_update_jobs().unwrap().len(), 1);
    library.verify().unwrap();
}
