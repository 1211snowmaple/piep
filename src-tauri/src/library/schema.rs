use super::{Error, Fingerprint, LibraryId, Result};
use rusqlite::Connection;

const APPLICATION_ID: i64 = 0x504C5632;
pub(crate) const VERSION: i64 = 38;
const BASELINE_VERSION: i64 = 34;
const BASELINE: &str = include_str!("schema.sql");
const MIGRATIONS: &[&str] = &[
    BASELINE,
    include_str!("migration_035_drop_job_history.sql"),
    include_str!("migration_036_attachment_text.sql"),
    include_str!("migration_037_attachment_recognition.sql"),
    include_str!("migration_038_suggestion_reviews.sql"),
];

// 旧 SQL 1〜34 の SHA-256（CRLF を LF にそろえて計算）。34 番の棚を移すときだけ照合する。
const HISTORICAL_CHECKSUMS: [&str; BASELINE_VERSION as usize] = [
    "8a0f1d0b634f0ac088be43d1557b2956a2d94765476c007c048d4e26ddbd9895",
    "35845edc0c694a71c673d2c6202d458d18e131754b30b76a76267eada3f4c616",
    "73417b068dadb754b037554ff20ecce249f0dfdb64971fd3c54908308d6f8209",
    "a3cbe775d6488cd5cb5f3395ad87e9782a95be26ce46589a755962a31d925de7",
    "4968de18b2d863f367f39ca96e4de7080284010fd8833feee6b434b9f1de5e53",
    "c21a382ef8bad981cf2721b993b62177df66a2e1a3bc2ce48a1a18e85e33bfa6",
    "86b8254ed39439f2af2b975a460e87478a7636a6bb3b5e9f693811ebe4e382ef",
    "465d811307682fbec803a1dedb67536f96436895b5ed4d4213cc90832722d83f",
    "993fb7377f6bc98e63c2974bfab935ba964ac65d254c02893554811dc8d7de85",
    "c57bbcb24fed6c6b69ebfc8b91865585f12a2675331da776d066b715368a1076",
    "f097365409d25a077de2203df1385c484e4817274a7aca7cf250fd32c90486ee",
    "b48d47cf79adc8b6d47f79d827857ba85fb17fc8abad82276bb3f45216e0dfbc",
    "a5d83a0d8544858e8fbe94205bc3816553d53e1834a6f84bfe9094b7d8a18101",
    "97d9e1ca1aa09f43762ea286a1b654bb4ae3c674a6d688e9f9fc26b8f4120bd4",
    "c9e58d06b544d02f194cb3fbfc78ed9a68b6fcc40ed1b516b62c02a51178e207",
    "4c45888b8f5efe17413622f96d3ca20e3316fdec281d0a10080639ab81cac9e3",
    "57cde3e48a1e2d0148eee03ebc57c757fa9e33bf4922e648702380f92ef21fc5",
    "5a049b8ac6143a4a85f50bd5a8b3481dcdd6a846e7d8296423d9725ad4ddfddc",
    "9732e20af419e895f922ff03e5cbbd0a6530685e87b9c2e2cd9b7708da7b52f1",
    "088dbb8b084011b6e4c5579e5d2d027c226cf85e3240d1cadf35c75c977a860f",
    "a133221565e3fd69d416411eb088100fd11ab6b0e85fbfd3d0d3a26e1c5c6a93",
    "6b042fa0d49f9d3a7a1796f18d41db80cdefcf50bd3cbdfc8e6335500d84f145",
    "db34a1a8bcfe8ee4a3c334b9f7f2c0b60aa4573090e6157e07a9f918820f91b2",
    "273d31d08548522a7d6212044bf5286138dbafb676b055401c80875f355ce0e6",
    "dcac2e4dc880cc540cb7d47d329aeda6116fa8504ebba4afc063205b70ecfcd5",
    "66a3dc54a619f762c0d163c00531543b579283b6f56afdea243cc8b676f3dc82",
    "7f44ea442422bc76a9d6de44e40ec7b990df8b42a445b92771198fd1b7f54803",
    "0b62c6ca8c49049861b0b4341c8e86bc8939a2eed2a1eb6c5ec05614992df91c",
    "4bdc018bb3517691dea0d2377d2a8428aa7592bb72ab5cc387ae47ccf6956991",
    "9a1e0e6117e5b7e41b4e285aca40c41b13f4c6466650cd209b644945b423831e",
    "54388fed30d444434a5e16801331e1eee7ade75594de4f5ae40486fae9ea2285",
    "053b5470d2fda2506ad41dcd8c3022f334fc29a02ee817afcf1ecfd82eb11eee",
    "3b6780b516c65d21a7674bfbb8cbc62a1ba221dc6df003a969491ecc95dfe901",
    "d1098828ed418c2d823f84a343b65d50d6f701cf2ebe25e6a4c405ddb12dc05a",
];

fn migration_checksum(sql: &str) -> Fingerprint {
    // Git のチェックアウト設定による CRLF/LF の違いは、スキーマの変更ではない。
    Fingerprint::of(sql.replace("\r\n", "\n").as_bytes())
}

pub(crate) fn create(conn: &mut Connection, library: LibraryId) -> Result<()> {
    if conn.query_row(
        "SELECT count(*) FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
        [],
        |r| r.get::<_, i64>(0),
    )? != 0
    {
        return Err(Error::Unsupported(
            "新規作成先に既存のテーブルがあります".into(),
        ));
    }
    configure(conn)?;
    let tx = conn.transaction()?;
    for sql in MIGRATIONS {
        tx.execute_batch(sql)?;
    }
    tx.execute(
        "INSERT INTO library_meta(singleton,library_id) VALUES(1,?1)",
        [library.as_bytes().as_slice()],
    )?;
    record_current_migrations(&tx, 0)?;
    tx.pragma_update(None, "application_id", APPLICATION_ID)?;
    tx.pragma_update(None, "user_version", VERSION)?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn open(conn: &Connection, library: LibraryId) -> Result<()> {
    // 未知の DB に WAL や DDL を適用する前に識別する。
    let app: i64 = conn.pragma_query_value(None, "application_id", |r| r.get(0))?;
    let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if app != APPLICATION_ID || !(BASELINE_VERSION..=VERSION).contains(&version) {
        return Err(Error::Unsupported(format!(
            "application_id={app}, schema={version}"
        )));
    }
    let id: Vec<u8> = conn.query_row(
        "SELECT library_id FROM library_meta WHERE singleton=1",
        [],
        |r| r.get(0),
    )?;
    if id != library.as_bytes() {
        return Err(Error::Integrity("ライブラリ ID が一致しません".into()));
    }
    let expected = if version == BASELINE_VERSION {
        (1..)
            .zip(HISTORICAL_CHECKSUMS)
            .map(|(version, checksum)| Ok((version, Fingerprint::parse(checksum)?.0.to_vec())))
            .collect::<Result<Vec<_>>>()?
    } else {
        current_migrations()
            .take_while(|(number, _)| *number <= version)
            .map(|(number, checksum)| (number, checksum.0.to_vec()))
            .collect()
    };
    if migration_records(conn)? != expected {
        return Err(Error::Integrity("スキーマの記録が一致しません".into()));
    }
    let (storage, reader, writer): (i64, i64, i64) = conn.query_row(
        "SELECT storage_version,min_reader_version,min_writer_version FROM library_meta WHERE singleton=1",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if storage != 1 || reader > 1 || writer > 1 {
        return Err(Error::Unsupported(format!(
            "保存形式={storage}, 最低読取版={reader}, 最低書込版={writer}"
        )));
    }
    configure(conn)?;
    if version < VERSION {
        let tx = conn.unchecked_transaction()?;
        for sql in &MIGRATIONS[(version - BASELINE_VERSION + 1) as usize..] {
            tx.execute_batch(sql)?;
        }
        // 基準の版の棚は、旧 1〜34 の記録を基準一つに置き換える。それより後の棚は、当てた分を足す。
        let recorded_through = if version == BASELINE_VERSION {
            tx.execute("DELETE FROM schema_migrations", [])?;
            BASELINE_VERSION - 1
        } else {
            version
        };
        record_current_migrations(&tx, recorded_through)?;
        tx.pragma_update(None, "user_version", VERSION)?;
        tx.commit()?;
    }
    Ok(())
}

fn migration_records(conn: &Connection) -> Result<Vec<(i64, Vec<u8>)>> {
    let mut stmt =
        conn.prepare("SELECT version,checksum FROM schema_migrations ORDER BY version")?;
    let records = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(records)
}

fn current_migrations() -> impl Iterator<Item = (i64, Fingerprint)> {
    (BASELINE_VERSION..).zip(MIGRATIONS.iter().map(|sql| migration_checksum(sql)))
}

/// `after` より後の番号の記録を足す。
fn record_current_migrations(conn: &Connection, after: i64) -> Result<()> {
    let mut stmt = conn.prepare("INSERT INTO schema_migrations VALUES(?1,?2,?3)")?;
    let now = chrono::Utc::now().timestamp_millis();
    for (version, checksum) in current_migrations().filter(|(number, _)| *number > after) {
        stmt.execute(rusqlite::params![version, checksum.0.as_slice(), now])?;
    }
    Ok(())
}

fn configure(conn: &Connection) -> Result<()> {
    conn.pragma_update(None, "foreign_keys", true)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    // 書き戻しが一度止まると WAL は数 GB まで伸びる。書き戻せたあと、使い直すときに
    // この大きさまで縮める（既定では一番伸びた大きさのまま残る）。
    conn.pragma_update(None, "journal_size_limit", 64 * 1024 * 1024)?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_shelf_has_only_the_baseline_and_increment_and_reopens() {
        let id = LibraryId::now_v7();
        let mut conn = Connection::open_in_memory().unwrap();
        create(&mut conn, id).unwrap();

        assert_eq!(
            conn.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            VERSION
        );
        open(&conn, id).unwrap();
        assert_eq!(
            migration_records(&conn).unwrap(),
            [
                (34, migration_checksum(BASELINE).0.to_vec()),
                (35, migration_checksum(MIGRATIONS[1]).0.to_vec()),
                (36, migration_checksum(MIGRATIONS[2]).0.to_vec()),
                (37, migration_checksum(MIGRATIONS[3]).0.to_vec()),
                (38, migration_checksum(MIGRATIONS[4]).0.to_vec()),
            ]
        );
    }

    #[test]
    fn a_shelf_below_the_baseline_is_unsupported() {
        let id = LibraryId::now_v7();
        let mut conn = Connection::open_in_memory().unwrap();
        create(&mut conn, id).unwrap();
        conn.pragma_update(None, "user_version", 33).unwrap();
        assert!(matches!(open(&conn, id), Err(Error::Unsupported(_))));
    }

    #[test]
    fn opening_a_version_34_shelf_removes_legacy_history_and_preserves_execution_and_receipts() {
        let id = LibraryId::now_v7();
        let conn = version_34(id);
        conn.execute_batch(
            "INSERT INTO content_files(id,original_size) VALUES(zeroblob(32),0);
             INSERT INTO job_history(id,origin,scope,mode,status,watch_saved,new_works_only,totals,processed,candidate_count,saved_count,error_count,started_at,updated_at)
                 VALUES(zeroblob(16),'legacy-update-v1','all','check_only','completed',0,0,1,1,0,0,0,1,2);
             INSERT INTO job_history_items(id,job_id,sequence,item_type,title,payload_file_id,status,created_at,updated_at)
                 VALUES(zeroblob(16),zeroblob(16),1,'work','記録',zeroblob(32),'done',1,2);
             INSERT INTO job_history_logs VALUES(zeroblob(16),zeroblob(16),1,'info','記録',2);
             UPDATE job_history SET sealed=1;
             INSERT INTO job_history_visibility VALUES(zeroblob(16),1,3);
             INSERT INTO outbox(sequence,request_id,watch_catalog_id,operation,payload_json,created_at)
                 VALUES(10,randomblob(16),1,'watch','{}',3);
             INSERT INTO outbox(sequence,request_id,history_catalog_id,operation,payload_json,created_at)
                 VALUES(50,randomblob(16),1,'job_history_visibility','{}',3);
             INSERT INTO execution_jobs(id,scope,mode,status,watch_saved,new_works_only,started_at,updated_at)
                 VALUES(zeroblob(16),'all','check_only','paused',0,0,'start','end');
             INSERT INTO execution_items(job_id,item_type,title,payload_file_id,status)
                 VALUES(zeroblob(16),'work','記録',zeroblob(32),'done');",
        ).unwrap();

        open(&conn, id).unwrap();
        open(&conn, id).unwrap();
        assert_eq!(
            migration_records(&conn).unwrap(),
            [
                (34, migration_checksum(BASELINE).0.to_vec()),
                (35, migration_checksum(MIGRATIONS[1]).0.to_vec()),
                (36, migration_checksum(MIGRATIONS[2]).0.to_vec()),
                (37, migration_checksum(MIGRATIONS[3]).0.to_vec()),
                (38, migration_checksum(MIGRATIONS[4]).0.to_vec()),
            ]
        );
        let count = |sql| conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(
            count("SELECT count(*) FROM sqlite_schema WHERE name GLOB 'job_history*'"),
            0
        );
        assert_eq!(
            count(
                "SELECT count(*) FROM pragma_table_info('outbox') WHERE name='history_catalog_id'"
            ),
            0
        );
        assert_eq!(count("SELECT count(*) FROM outbox"), 1);
        assert_eq!(
            count("SELECT sequence FROM outbox WHERE operation='watch'"),
            10
        );
        assert_eq!(
            count("SELECT seq FROM sqlite_sequence WHERE name='outbox'"),
            50
        );
        assert_eq!(
            count("SELECT count(*) FROM execution_jobs WHERE status='paused'"),
            1
        );
        assert_eq!(
            count("SELECT count(*) FROM execution_items WHERE status='done'"),
            1
        );
        assert_eq!(count("SELECT count(*) FROM pragma_foreign_key_check"), 0);
    }

    #[test]
    fn pending_edit_images_reference_content_files() {
        let id = LibraryId::now_v7();
        let mut conn = Connection::open_in_memory().unwrap();
        create(&mut conn, id).unwrap();
        conn.execute(
            "INSERT INTO content_files(id,original_size) VALUES(zeroblob(32),0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO pending_edit_images VALUES(zeroblob(16),zeroblob(32),123)",
            [],
        )
        .unwrap();
        assert!(conn.execute("DELETE FROM content_files", []).is_err());
    }

    fn version_34(id: LibraryId) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        configure(&conn).unwrap();
        conn.execute_batch(BASELINE).unwrap();
        conn.execute(
            "INSERT INTO library_meta(singleton,library_id,generation) VALUES(1,?1,42)",
            [id.as_bytes().as_slice()],
        )
        .unwrap();
        for (version, checksum) in (1_i64..).zip(HISTORICAL_CHECKSUMS) {
            conn.execute(
                "INSERT INTO schema_migrations VALUES(?1,unhex(?2),0)",
                rusqlite::params![version, checksum],
            )
            .unwrap();
        }
        conn.pragma_update(None, "application_id", APPLICATION_ID)
            .unwrap();
        conn.pragma_update(None, "user_version", BASELINE_VERSION)
            .unwrap();
        conn
    }

    #[test]
    fn forward_migrations_preserve_identity_and_roll_back_every_change_on_failure() {
        let id = LibraryId::now_v7();
        let conn = version_34(id);
        let before = migration_records(&conn).unwrap();
        // 35 番の記録を足すところで失敗させ、DDL と旧記録の削除が戻ることを確かめる。
        conn.execute_batch(
            "CREATE TRIGGER reject_migration BEFORE INSERT ON schema_migrations
             WHEN NEW.version=35 BEGIN SELECT RAISE(ABORT,'test failure'); END;",
        )
        .unwrap();
        assert!(open(&conn, id).is_err());
        assert_eq!(
            conn.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            BASELINE_VERSION
        );
        assert_eq!(migration_records(&conn).unwrap(), before);
        assert_eq!(
            conn.query_row("SELECT count(*) FROM job_history", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );

        conn.execute_batch("DROP TRIGGER reject_migration").unwrap();
        open(&conn, id).unwrap();
        assert_eq!(
            conn.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            VERSION
        );
        assert_eq!(
            conn.query_row("SELECT generation FROM library_meta", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            42
        );
        assert_eq!(migration_records(&conn).unwrap().len(), MIGRATIONS.len());
        open(&conn, id).unwrap();
    }

    #[test]
    fn unsupported_minimum_versions_and_tampered_history_stop_before_forward_migration() {
        let id = LibraryId::now_v7();
        let conn = version_34(id);
        conn.execute("UPDATE library_meta SET min_writer_version=2", [])
            .unwrap();
        assert!(matches!(open(&conn, id), Err(Error::Unsupported(_))));
        conn.execute("UPDATE library_meta SET min_writer_version=1", [])
            .unwrap();
        conn.execute(
            "UPDATE schema_migrations SET checksum=zeroblob(32) WHERE version=1",
            [],
        )
        .unwrap();
        assert!(matches!(open(&conn, id), Err(Error::Integrity(_))));
        assert_eq!(
            conn.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            BASELINE_VERSION
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM job_history", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn migration_checksums_ignore_checkout_newlines_and_still_detect_schema_changes() {
        let id = LibraryId::now_v7();
        let mut conn = Connection::open_in_memory().unwrap();
        create(&mut conn, id).unwrap();
        let lf = BASELINE.replace("\r\n", "\n");
        let crlf = lf.replace('\n', "\r\n");
        assert_eq!(migration_checksum(&lf), migration_checksum(&crlf));
        // LF でビルドされた別環境の記録でも、この環境から開ける。
        conn.execute(
            "UPDATE schema_migrations SET checksum=?1 WHERE version=34",
            [Fingerprint::of(lf.as_bytes()).0.as_slice()],
        )
        .unwrap();
        open(&conn, id).unwrap();
        let changed = migration_checksum(&lf.replace("generation >= 0", "generation >= 1"));
        conn.execute(
            "UPDATE schema_migrations SET checksum=?1 WHERE version=34",
            [changed.0.as_slice()],
        )
        .unwrap();
        assert!(matches!(open(&conn, id), Err(Error::Integrity(_))));
    }
    #[test]
    fn a_newer_required_writer_is_rejected_without_resetting_the_library() {
        let id = LibraryId::now_v7();
        let mut conn = Connection::open_in_memory().unwrap();
        create(&mut conn, id).unwrap();
        conn.execute(
            "UPDATE library_meta SET min_writer_version=2,generation=42",
            [],
        )
        .unwrap();
        assert!(matches!(open(&conn, id), Err(Error::Unsupported(_))));
        assert_eq!(
            conn.query_row("SELECT generation FROM library_meta", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            42
        );
        assert_eq!(
            conn.query_row("SELECT min_writer_version FROM library_meta", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
    }
    #[test]
    fn new_schema_has_enforced_ownership_and_never_resets_a_foreign_database() {
        let id = LibraryId::now_v7();
        let mut conn = Connection::open_in_memory().unwrap();
        create(&mut conn, id).unwrap();
        open(&conn, id).unwrap();
        let work = LibraryId::now_v7();
        conn.execute(
            "INSERT INTO entities(id,kind,created_at) VALUES(?1,'work',0)",
            [work.as_bytes().as_slice()],
        )
        .unwrap();
        assert!(conn
            .execute(
                "INSERT INTO people(id) VALUES(?1)",
                [work.as_bytes().as_slice()]
            )
            .is_err());
        assert!(conn
            .execute(
                "INSERT INTO external_identities VALUES('pixiv','person','123',?1)",
                [work.as_bytes().as_slice()]
            )
            .is_err());
        assert!(conn
            .execute(
                "INSERT INTO chunks VALUES(?1,-1)",
                [Fingerprint::of(b"x").0.as_slice()]
            )
            .is_err());
        conn.pragma_update(None, "user_version", 99).unwrap();
        assert!(open(&conn, id).is_err());
        assert_eq!(
            conn.query_row("SELECT count(*) FROM entities", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert!(create(&mut conn, id).is_err());
    }
}
