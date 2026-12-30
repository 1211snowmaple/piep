use super::{
    schema, shipment::RECEIVED_MARKER, store::regular_directory, BodyFormat, ContentFile, Error,
    Fingerprint, LibraryId, ObjectStore, Result, SourceBody,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};

pub(super) const SOURCE_FIELDS_V1: &[&str] = &[
    "title",
    "caption",
    "tags",
    "series_id",
    "author_key",
    "author_role",
    "create_date",
    "content_type",
    "display_name",
    "description",
    "links",
    "profile_items",
    "is_concluded",
    "published_content_count",
];

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EntityKind {
    Work,
    Person,
    Series,
    Collection,
}
impl EntityKind {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Work => "work",
            Self::Person => "person",
            Self::Series => "series",
            Self::Collection => "collection",
        }
    }
}

/// 一つの観測で取得した画像。品質・取得元の識別とバイト列の識別を分離する。
pub enum CaptureSource {
    Bytes(Vec<u8>),
    File(PathBuf),
}
impl From<Vec<u8>> for CaptureSource {
    fn from(bytes: Vec<u8>) -> Self {
        Self::Bytes(bytes)
    }
}
impl CaptureSource {
    /// 保管と復元検査を一度で済ませ、DB へ登録できる形で返す。
    pub(super) fn store(&self, objects: &ObjectStore) -> Result<PreparedFile> {
        Ok(match self {
            Self::Bytes(bytes) => objects.put_stored(Cursor::new(bytes))?,
            Self::File(path) => objects.put_path_stored(path)?,
        }
        .into())
    }
}

pub struct CapturedMedia {
    pub slot: String,
    pub role: String,
    pub source_key: Option<String>,
    pub source_url: Option<String>,
    pub quality: String,
    pub original_name: String,
    pub mime_type: String,
    pub bytes: Option<CaptureSource>,
}

pub struct CapturedAttachment {
    pub slot: String,
    pub original_name: String,
    pub mime_type: Option<String>,
    pub bytes: CaptureSource,
}

/// 同じ request_id の再送は同じ結果になる。未知の項目は metadata に入れない。
pub struct Capture {
    pub request_id: LibraryId,
    /// 元の取得日時。移行時の記録日時とは別に保持する。
    pub acquired_at: Option<i64>,
    pub provider: String,
    pub external_key: String,
    pub kind: EntityKind,
    pub route: String,
    pub raw: CaptureSource,
    pub metadata: BTreeMap<String, Value>,
    pub field_states: BTreeMap<String, String>,
    pub body: Option<SourceBody>,
    pub media: Vec<CapturedMedia>,
    pub attachments: Vec<CapturedAttachment>,
}

/// 同じ要求 ID が前と違う内容で送られたときの、完全性の失敗の文言。送り手は、これを見て
/// 中身が変わった版を別の要求で送り直す。
pub(crate) const REQUEST_REUSED: &str = "同じ要求 ID が異なる内容で再送されました";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CaptureResult {
    pub entity_id: LibraryId,
    pub snapshot_id: LibraryId,
    pub created_revision: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkSummary {
    pub id: LibraryId,
    pub snapshot_id: LibraryId,
    pub title: String,
    pub author_name: String,
    pub text_length: u64,
    pub logical_size: u64,
    pub published_at: Option<i64>,
}

#[derive(Serialize, Deserialize)]
struct FormatMarker {
    format: String,
    version: u32,
    library_id: LibraryId,
}

#[derive(Serialize)]
struct StagedMedia<'a> {
    slot: &'a str,
    role: &'a str,
    source_key: &'a Option<String>,
    source_url: &'a Option<String>,
    quality: &'a str,
    original_name: &'a str,
    mime_type: &'a str,
    file: Option<ContentFile>,
}

struct StagedBody {
    file: ContentFile,
    format: BodyFormat,
    semantic: Fingerprint,
    text_length: u64,
}
struct StoredBody {
    file: Option<Vec<u8>>,
    format: Option<String>,
    semantic: Option<Vec<u8>>,
    rule: i64,
}

/// 棚だけを開く。未知の DB を初期化したり、ほかの形の DB を移したりしない。
pub struct Library {
    root: PathBuf,
    pub id: LibraryId,
    pub objects: ObjectStore,
    /// いま貸している読み取り。返されないものが WAL の書き戻しを止めるので見張る。
    ///
    /// **`conn` より前に置く（先に捨てる）。** 見張りは書き手の接続で WAL の様子を読む。
    /// `Loans` を捨てるときに見張りがその接続を手放すまで待つので、棚を閉じた時点で
    /// 接続も閉じている（閉じた直後にフォルダーの名前を変える処理が、Windows で
    /// 開いたままのファイルに当たらない）。
    pub(super) loans: super::reader_loans::Loans,
    /// 書き込みはこの一本だけが行う。
    /// 読み取りの見張りも WAL の様子を読むのに使う（`reader_loans`）。
    pub(crate) conn: Arc<Mutex<Connection>>,
    /// 使い終えた読み取り専用の接続。`reader` が貸し出す。
    readers: Mutex<Vec<Connection>>,
    /// 実体の回収と、台帳の全ファイルを読む処理（検証・バックアップ）を同時に走らせない。
    pub(crate) storage_gate: Mutex<()>,
    /// 回収の参照確認と隔離に対し、実体の保存・再利用から台帳確定までを守る。
    /// 両方を取る処理では storage_gate が先で、台帳の書き込み接続は最後に取る。
    pub(crate) object_writes: parking_lot::RwLock<()>,
    /// 台帳の写しが送信側にある間だけ、その実体を回収対象から外す。
    pub(super) shipments: Mutex<Vec<Weak<[super::FileChunk]>>>,
    /// 索引の形式の確認と作り直しを一つずつ行う。二つの同期が同時に「合わない」と見ると、
    /// 片方が作り始めた索引をもう片方が消す。
    // 保管だけを組む試験（tests/library_core.rs）には検索が入らない。
    #[allow(dead_code)]
    pub(crate) index_setup: Mutex<()>,
    _process_lock: File,
}

/// 検査・復元・取り込み用に開いた写し。台帳の接続を閉じてから一時フォルダーを消す。
pub struct Archive {
    library: Library,
    source_root: PathBuf,
    _scratch: tempfile::TempDir,
    _source_lock: Option<File>,
}

impl Archive {
    pub(crate) fn source_root(&self) -> &Path {
        &self.source_root
    }
}

impl std::ops::Deref for Archive {
    type Target = Library;

    fn deref(&self) -> &Self::Target {
        &self.library
    }
}

/// 読み取り専用の接続。借りているあいだは同じ時点の状態を読み、手放すと戻る。
/// WAL なので、保存の確定や長い検証と互いに待たない。
pub(crate) struct Reader<'a> {
    conn: Option<Connection>,
    pool: &'a Mutex<Vec<Connection>>,
    loans: &'a super::reader_loans::Loans,
    loan: u64,
}

impl std::ops::Deref for Reader<'_> {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.conn.as_ref().expect("借りている間は接続がある")
    }
}

impl Drop for Reader<'_> {
    fn drop(&mut self) {
        self.loans.give_back(self.loan);
        let Some(conn) = self.conn.take() else { return };
        // 読み取りを閉じられなかった接続は、古い時点を見せ続けないよう捨てる。
        if conn.execute_batch("ROLLBACK").is_err() {
            return;
        }
        if let Ok(mut pool) = self.pool.lock() {
            if pool.len() < Library::IDLE_READERS {
                pool.push(conn);
            }
        }
    }
}

/// 使い回す実体のうち、一度に中身まで読み直す割合（この数分の 1）。
const RECHECK_SLICES: u8 = 64;

/// 棚の実体のうち、読み直さずに使い回せるもの。実体は置くときに中身を検証してあり、その後は
/// 変わらないので、ふだんはフォルダーの一覧の長さを台帳の記録と照らすだけにする。長さの変わらない
/// 化けは、毎回選び直す一部を中身まで読んで見つける。
pub struct ReusableObjects {
    objects: ObjectStore,
    intact: HashSet<Fingerprint>,
    slice: u8,
}

impl ReusableObjects {
    pub fn contains(&self, chunk: &super::FileChunk) -> Result<bool> {
        if chunk.id.0[0] % RECHECK_SLICES != self.slice && self.intact.contains(&chunk.id) {
            return Ok(true);
        }
        let state = self.objects.inspect_chunk(chunk)?;
        Ok(matches!(state, piep_storage::ChunkState::Verified))
    }
}

/// 棚の検査の範囲。
#[derive(Clone, Copy)]
pub(crate) struct VerifyScope<'a> {
    /// 検査を通して実体をハードリンクで共有した同じ棚の前の写しと、ファイルか実体の組。
    /// 棚全体の検査へは「前の写しから取らなかった実体」を、個々の検査へは「変わっていない
    /// ファイル」を渡す。
    pub previous: Option<(&'a Library, &'a HashSet<Fingerprint>)>,
    /// 真を返したら打ち切る。
    pub canceled: &'a (dyn Fn() -> bool + Sync),
}

impl VerifyScope<'_> {
    pub(super) fn check(&self) -> Result<()> {
        if (self.canceled)() {
            return Err(Error::Canceled);
        }
        Ok(())
    }
}

/// 実体を読んで確かめ終えた、DB へ登録できるファイル。
pub(crate) struct PreparedFile {
    pub(crate) file: ContentFile,
    encodings: Vec<piep_storage::ChunkEncoding>,
}

impl From<piep_storage::StoredFile> for PreparedFile {
    fn from(stored: piep_storage::StoredFile) -> Self {
        Self {
            file: stored.file,
            encodings: stored.encodings,
        }
    }
}

fn sql_size(value: u64) -> Result<i64> {
    i64::try_from(value).map_err(|_| Error::Integrity("DB に記録できるサイズを超えました".into()))
}

fn read_size(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<u64> {
    let value: i64 = row.get(index)?;
    u64::try_from(value).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(index, value))
}

fn uuid(bytes: Vec<u8>) -> Result<LibraryId> {
    LibraryId::from_slice(&bytes).map_err(|_| Error::Integrity("UUID の長さが不正です".into()))
}

/// 取得元の鍵で決まる識別子。同じ棚の写しへ別々に保存しても、同じ作品・作者・シリーズ・タグ・
/// 画像は同じ識別子になるので、片方の保存をもう片方へ行ごと写せる。棚の識別子を混ぜ、別の棚の
/// 行とは重ならないようにする。時刻を持たないので UUID の版は 8 にする。
fn source_id(conn: &Connection, kind: &str, key: &[&str]) -> Result<LibraryId> {
    let library: Vec<u8> = conn.query_row(
        "SELECT library_id FROM library_meta WHERE singleton=1",
        [],
        |r| r.get(0),
    )?;
    let hash = Fingerprint::of(&serde_json::to_vec(&("source-id-v1", library, kind, key))?);
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&hash.0[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(LibraryId::from_bytes(bytes))
}

pub(super) const LIBRARY_MARKER: &str = "library.json";
pub(super) const CREATION_MARKER: &str = ".creation.json";
const CREATION_WRITING: &str = ".creation.json.part";
const LOCK_FILE: &str = ".library.lock";

impl Library {
    pub fn create(root: &Path) -> Result<Self> {
        Self::create_with_id(root, LibraryId::now_v7())
    }

    fn create_with_id(root: &Path, id: LibraryId) -> Result<Self> {
        if let (Some(parent), Some(name)) = (root.parent(), root.file_name()) {
            if parent
                .canonicalize()
                .is_ok_and(|parent| super::publish::is_staged_copy(&parent.join(name)))
            {
                return Err(Error::UnsafePath(root.into()));
            }
        }
        fs::create_dir_all(root)?;
        Self::initialize(root, id, false)
    }

    pub(super) fn create_staged_copy(root: &Path, id: LibraryId) -> Result<Self> {
        fs::create_dir(root)?;
        Self::initialize(root, id, true)
    }

    pub(super) fn write_format_marker(path: &Path, id: LibraryId) -> Result<()> {
        let marker = FormatMarker {
            format: "piep-library".into(),
            version: 1,
            library_id: id,
        };
        let mut output = OpenOptions::new().write(true).create_new(true).open(path)?;
        output.write_all(&serde_json::to_vec_pretty(&marker)?)?;
        output.sync_all()?;
        Ok(())
    }

    fn prepare_creation(root: &Path, pending: &Path, id: LibraryId) -> Result<LibraryId> {
        // 作成の記録は一時の名前で書き終えてから公開する。書きかけの一時ファイルは捨てる。
        let writing = root.join(CREATION_WRITING);
        let resuming = pending.try_exists()?;
        // 作成操作の記録がある場合だけ再開する。未知の既存フォルダーを棚にしない。
        for entry in fs::read_dir(root)? {
            let name = entry?.file_name();
            if name != ".library.lock"
                && name != CREATION_WRITING
                && !(resuming
                    && (name == CREATION_MARKER
                        || matches!(
                            name.to_str(),
                            Some("library.db" | "library.db-wal" | "library.db-shm" | "objects")
                        )))
            {
                return Err(Error::Unsupported(
                    "新規作成先は空のフォルダーにしてください".into(),
                ));
            }
        }
        if resuming {
            super::store::regular_file(pending)?;
            let mut bytes = Vec::new();
            File::open(pending)?.take(65537).read_to_end(&mut bytes)?;
            if bytes.len() > 65536 {
                return Err(Error::Unsupported("作成操作の記録が不正です".into()));
            }
            let marker: FormatMarker = serde_json::from_slice(&bytes)?;
            if marker.format != "piep-library" || marker.version != 1 {
                return Err(Error::Unsupported("作成操作の形式が異なります".into()));
            }
            return Ok(marker.library_id);
        }
        if writing.try_exists()? {
            super::store::regular_file(&writing)?;
            fs::remove_file(&writing)?;
        }
        Self::write_format_marker(&writing, id)?;
        fs::rename(&writing, pending)?;
        super::store::sync_directory(root)?;
        Ok(id)
    }

    fn initialize(root: &Path, id: LibraryId, staged: bool) -> Result<Self> {
        regular_directory(root)?;
        let canonical = root.canonicalize()?;
        if !staged && super::publish::is_staged_copy(&canonical) {
            return Err(Error::UnsafePath(root.into()));
        }
        let root = canonical.as_path();
        let lock = Self::lock(root)?;
        let pending = root.join(CREATION_MARKER);
        let id = if staged {
            id
        } else {
            Self::prepare_creation(root, &pending, id)?
        };
        if root.join("library.db").try_exists()? {
            super::store::regular_file(&root.join("library.db"))?;
        }
        let mut conn = Connection::open(root.join("library.db"))?;
        let tables: i64 = conn.query_row(
            "SELECT count(*) FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
            [],
            |r| r.get(0),
        )?;
        if tables == 0 {
            schema::create(&mut conn, id)?;
        } else {
            schema::open(&conn, id)?;
        }
        let objects = Self::open_objects(root)?;
        if !staged {
            fs::rename(pending, root.join(LIBRARY_MARKER))?;
            super::store::sync_directory(root)?;
        }
        let library = Self::from_connection(canonical, id, objects, conn, lock);
        library.ensure_work_list()?;
        library.run_library_tasks()?;
        Ok(library)
    }

    pub fn open(root: &Path) -> Result<Self> {
        let library = Self::open_for_serving(root, None)?;
        library.run_library_tasks()?;
        Ok(library)
    }

    /// 設定で指定した棚かを、DB の更新を始める前に照合する。
    pub fn open_matching(root: &Path, expected: LibraryId) -> Result<Self> {
        Self::open_for_serving(root, Some(expected))
    }

    /// 棚の部分写し（作者・シリーズのアーカイブ）を開く。形式の記録の名前が棚と違うので、
    /// 部分写しは棚として開けず（復元の候補にもならず）、棚も部分写しとしては開けない。
    pub fn open_part(root: &Path) -> Result<Archive> {
        Self::open_archive(root, super::partial::PART_MARKER)
    }

    pub(crate) fn open_backup(root: &Path) -> Result<Archive> {
        Self::open_archive(root, LIBRARY_MARKER)
    }

    /// 台帳を開かず、公開された棚の名札から識別子を読む。
    pub fn backup_identity(root: &Path) -> Result<LibraryId> {
        Self::read_marker(&Self::published_root(root)?.join(LIBRARY_MARKER))
    }

    fn open_archive(root: &Path, marker_name: &str) -> Result<Archive> {
        let source = Self::published_root(root)?;
        let lock_path = source.join(LOCK_FILE);
        let source_lock = if lock_path.try_exists()? {
            super::store::regular_file(&lock_path)?;
            let file = File::open(&lock_path)?;
            match file.try_lock_shared() {
                Ok(()) => Some(file),
                Err(std::fs::TryLockError::WouldBlock) => return Err(Error::Busy),
                Err(std::fs::TryLockError::Error(error)) => return Err(error.into()),
            }
        } else {
            // 台帳・名札・実体だけを手で移した写しでは、錠のファイルがない。
            None
        };
        let id = Self::read_marker(&source.join(marker_name))?;
        // 元の台帳は SQLite で開かず、補助ファイルの作成や書き戻しも一時側で行う。
        let scratch = tempfile::Builder::new().prefix("piep-archive-").tempdir()?;
        let root = scratch.path().canonicalize()?;
        for name in ["library.db", "library.db-wal", RECEIVED_MARKER] {
            let file = source.join(name);
            if name == "library.db" || file.try_exists()? {
                super::store::regular_file(&file)?;
                std::io::copy(
                    &mut File::open(file)?,
                    &mut File::create_new(root.join(name))?,
                )?;
            }
        }
        let conn = Connection::open_with_flags(
            root.join("library.db"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        schema::open(&conn, id)?;
        let objects = Self::existing_objects(&source)?;
        let lock = Self::lock(&root)?;
        let library = Self::from_connection(root, id, objects, conn, lock);
        library.ensure_work_list()?;
        Ok(Archive {
            library,
            source_root: source,
            _scratch: scratch,
            _source_lock: source_lock,
        })
    }

    fn published_root(root: &Path) -> Result<PathBuf> {
        regular_directory(root)?;
        let canonical = root.canonicalize()?;
        if super::publish::is_staged_copy(&canonical) {
            return Err(Error::UnsafePath(root.into()));
        }
        Ok(canonical)
    }

    fn read_marker(path: &Path) -> Result<LibraryId> {
        super::store::regular_file(path)?;
        let mut input = Vec::new();
        File::open(path)?.take(65537).read_to_end(&mut input)?;
        if input.len() > 65536 {
            return Err(Error::Unsupported("形式の記録が大きすぎます".into()));
        }
        let marker: FormatMarker = serde_json::from_slice(&input)?;
        if marker.format != "piep-library" || marker.version != 1 {
            return Err(Error::Unsupported(
                "保存形式または最低対応版が異なります".into(),
            ));
        }
        Ok(marker.library_id)
    }

    /// 配信用の写しの形式をそろえ、送り手が決めた保存版とその識別子を保つ。
    pub(crate) fn open_for_serving(root: &Path, expected: Option<LibraryId>) -> Result<Self> {
        let root = Self::published_root(root)?;
        let lock = Self::lock(&root)?;
        let id = Self::read_marker(&root.join(LIBRARY_MARKER))?;
        if expected.is_some_and(|expected| expected != id) {
            return Err(Error::Integrity(
                "指定したライブラリ ID が保存済みのライブラリと一致しません".into(),
            ));
        }
        super::store::regular_file(&root.join("library.db"))?;
        let conn = Connection::open_with_flags(
            root.join("library.db"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        schema::open(&conn, id)?;
        let objects = Self::existing_objects(&root)?;
        let library = Self::from_connection(root, id, objects, conn, lock);
        library.ensure_work_list()?;
        Ok(library)
    }

    fn existing_objects(root: &Path) -> Result<ObjectStore> {
        regular_directory(&root.join("objects"))?;
        regular_directory(&root.join("objects").join("v1"))?;
        ObjectStore::open(&root.join("objects").join("v1")).map_err(Into::into)
    }

    fn from_connection(
        root: PathBuf,
        id: LibraryId,
        objects: ObjectStore,
        conn: Connection,
        lock: File,
    ) -> Self {
        let conn = Arc::new(Mutex::new(conn));
        Self {
            root,
            id,
            objects,
            loans: super::reader_loans::Loans::new(&conn),
            conn,
            readers: Mutex::new(Vec::new()),
            storage_gate: Mutex::new(()),
            index_setup: Mutex::new(()),
            object_writes: parking_lot::RwLock::new(()),
            shipments: Mutex::new(Vec::new()),
            _process_lock: lock,
        }
    }

    fn open_objects(root: &Path) -> Result<ObjectStore> {
        let parent = root.join("objects");
        match fs::create_dir(&parent) {
            Ok(()) => super::store::sync_directory(root)?,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(error) => return Err(error.into()),
        }
        regular_directory(&parent)?;
        ObjectStore::open(&parent.join("v1")).map_err(Into::into)
    }

    fn lock(root: &Path) -> Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(root.join(LOCK_FILE))?;
        match file.try_lock() {
            Ok(()) => Ok(file),
            Err(std::fs::TryLockError::WouldBlock) => Err(Error::Busy),
            Err(std::fs::TryLockError::Error(e)) => Err(e.into()),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 同時に何本でも借りられるが、使い終えて残すのはこの本数まで。
    const IDLE_READERS: usize = 4;

    /// 読み取り専用の接続を借りる。書き込み用の一本をふさがないので、
    /// 一覧・読書・配信・検証が保存の確定を待たず、互いにも待たない。
    /// 借りた場所を記録し、長く返されないものは場所をログに出す（`reader_loans`）。
    #[track_caller]
    pub(crate) fn reader(&self) -> Result<Reader<'_>> {
        let place = std::panic::Location::caller();
        let idle = self.readers.lock().map_err(|_| Error::Busy)?.pop();
        let conn = match idle {
            Some(conn) => conn,
            None => {
                let conn = Connection::open_with_flags(
                    self.root.join("library.db"),
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                        | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
                )?;
                conn.busy_timeout(std::time::Duration::from_secs(5))?;
                conn.pragma_update(None, "query_only", true)?;
                conn
            }
        };
        // 複数の問い合わせが、途中で確定した保存をまたいで別々の時点を読まないようにする。
        conn.execute_batch("BEGIN")?;
        Ok(Reader {
            conn: Some(conn),
            pool: &self.readers,
            loans: &self.loans,
            loan: self.loans.lend(place),
        })
    }

    /// 保管済みのファイルを DB へ登録する前に、実体を一度だけ読んで確かめる。
    /// いま保管したばかりのものは `store_bytes` を使い、読み直しを重ねない。
    pub(crate) fn prepare_file(&self, file: &ContentFile) -> Result<PreparedFile> {
        Ok(self.objects.inspect(file)?.into())
    }

    /// 保管の中で読み戻して確かめた結果を、そのまま登録に使う。
    pub(crate) fn store_bytes(&self, bytes: &[u8]) -> Result<PreparedFile> {
        Ok(self.objects.put_stored(Cursor::new(bytes))?.into())
    }

    pub(crate) fn register_file(tx: &Connection, prepared: &PreparedFile) -> Result<()> {
        let file = &prepared.file;
        let existing: Option<(i64, bool)> = tx
            .query_row(
                "SELECT original_size,sealed FROM content_files WHERE id=?1",
                [file.id.0.as_slice()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((size, sealed)) = existing {
            if !sealed
                || size != sql_size(file.length)?
                || Self::file_from_conn(tx, file.id)? != *file
            {
                return Err(Error::Integrity(
                    "既存の元ファイルの記録が不完全か不一致です".into(),
                ));
            }
            return Ok(());
        }
        tx.execute(
            "INSERT INTO content_files(id,original_size) VALUES(?1,?2)",
            params![file.id.0.as_slice(), sql_size(file.length)?],
        )?;
        let size: i64 = tx.query_row(
            "SELECT original_size FROM content_files WHERE id=?1",
            [file.id.0.as_slice()],
            |r| r.get(0),
        )?;
        if size != sql_size(file.length)? {
            return Err(Error::Integrity(
                "元ファイルのサイズの記録が不一致です".into(),
            ));
        }
        let mut offset = 0;
        if file.chunks.len() != prepared.encodings.len() {
            return Err(Error::Integrity(
                "部分実体と保存表現の個数が一致しません".into(),
            ));
        }
        for (i, (chunk, encoding)) in file.chunks.iter().zip(&prepared.encodings).enumerate() {
            tx.execute(
                "INSERT OR IGNORE INTO chunks VALUES(?1,?2)",
                params![chunk.id.0.as_slice(), sql_size(chunk.length)?],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO chunk_storage VALUES(?1,?2,?3,?4)",
                params![
                    chunk.id.0.as_slice(),
                    encoding.codec,
                    sql_size(encoding.stored_bytes)?,
                    chrono::Utc::now().timestamp_millis()
                ],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO file_chunks VALUES(?1,?2,?3,?4)",
                params![
                    file.id.0.as_slice(),
                    sql_size(i as u64)?,
                    sql_size(offset)?,
                    chunk.id.0.as_slice()
                ],
            )?;
            offset += chunk.length;
        }
        if Self::file_from_conn(tx, file.id)? != *file {
            return Err(Error::Integrity(
                "既存の元ファイルと部分実体の記録が不一致です".into(),
            ));
        }
        tx.execute(
            "UPDATE content_files SET sealed=1 WHERE id=?1",
            [file.id.0.as_slice()],
        )?;
        Ok(())
    }

    pub(crate) fn file_from_conn(conn: &Connection, id: Fingerprint) -> Result<ContentFile> {
        let length = conn
            .prepare_cached("SELECT original_size FROM content_files WHERE id=?1")?
            .query_row([id.0.as_slice()], |r| read_size(r, 0))?;
        let mut statement = conn.prepare_cached("SELECT c.id,c.original_size,f.ordinal,f.offset FROM file_chunks f JOIN chunks c ON c.id=f.chunk_id WHERE f.file_id=?1 ORDER BY f.ordinal")?;
        let mut chunks = Vec::new();
        let mut expected_offset = 0;
        for row in statement.query_map([id.0.as_slice()], |r| {
            Ok((
                r.get::<_, Vec<u8>>(0)?,
                read_size(r, 1)?,
                read_size(r, 2)?,
                read_size(r, 3)?,
            ))
        })? {
            let (hash, length, ordinal, offset) = row?;
            if ordinal != chunks.len() as u64 || offset != expected_offset {
                return Err(Error::Integrity(
                    "ファイルの部分実体の順序または位置が不正です".into(),
                ));
            }
            expected_offset += length;
            let hash: [u8; 32] = hash
                .try_into()
                .map_err(|_| Error::Integrity("部分実体の ID が不正です".into()))?;
            chunks.push(super::FileChunk {
                id: Fingerprint(hash),
                length,
            });
        }
        Ok(ContentFile { id, length, chunks })
    }

    pub fn file(&self, id: Fingerprint) -> Result<ContentFile> {
        let conn = self.reader()?;
        Self::file_from_conn(&conn, id)
    }

    /// 画像を選ぶたびに、保存までの保留を一つ作る。同じ画像を別の画面で選んだ場合も独立する。
    pub fn store_pending_image(&self, source: &CaptureSource) -> Result<(ContentFile, LibraryId)> {
        let selection = LibraryId::now_v7();
        let file = self.store_original_with_selection(source, Some(selection))?;
        Ok((file, selection))
    }

    #[cfg(test)]
    pub fn store_original(&self, source: &CaptureSource) -> Result<ContentFile> {
        self.store_original_with_selection(source, None)
    }

    fn store_original_with_selection(
        &self,
        source: &CaptureSource,
        selection: Option<LibraryId>,
    ) -> Result<ContentFile> {
        let _writing = self.object_writes.read();
        let prepared = source.store(&self.objects)?;
        let mut conn = self.conn.lock().map_err(|_| Error::Busy)?;
        let tx = conn.transaction()?;
        Self::register_file(&tx, &prepared)?;
        if let Some(selection) = selection {
            let expires_at = (chrono::Utc::now() + chrono::TimeDelta::days(1)).timestamp_millis();
            tx.execute(
                "INSERT INTO pending_edit_images(id,file_id,expires_at) VALUES(?1,?2,?3)",
                params![
                    selection.as_bytes().as_slice(),
                    prepared.file.id.0.as_slice(),
                    expires_at
                ],
            )?;
        }
        tx.commit()?;
        Ok(prepared.file)
    }

    /// 正式な参照ができたトランザクションで、対応する選択だけを外す。
    pub(crate) fn consume_image_selection(
        tx: &Connection,
        selection: LibraryId,
        file: Fingerprint,
    ) -> Result<()> {
        tx.execute(
            "DELETE FROM pending_edit_images WHERE id=?1 AND file_id=?2",
            params![selection.as_bytes().as_slice(), file.0.as_slice()],
        )?;
        Ok(())
    }

    /// オフライン入力の取り込み用。ネットワーク取得は開始記録を作ってから完了する。
    #[cfg(test)]
    pub(crate) fn capture(&self, capture: Capture) -> Result<CaptureResult> {
        self.capture_prepared(capture, None)
    }

    pub(super) fn capture_prepared(
        &self,
        capture: Capture,
        context: Option<super::acquisitions::CompletionContext>,
    ) -> Result<CaptureResult> {
        self.capture_prepared_with(capture, context, || {})
    }

    pub(super) fn capture_prepared_with(
        &self,
        mut capture: Capture,
        context: Option<super::acquisitions::CompletionContext>,
        before_commit: impl FnOnce(),
    ) -> Result<CaptureResult> {
        if capture
            .acquired_at
            .is_some_and(|time| chrono::DateTime::from_timestamp_millis(time).is_none())
        {
            return Err(Error::Integrity("取得日時が不正です".into()));
        }
        if let Some(Value::Array(tags)) = capture.metadata.get_mut("tags") {
            if tags.iter().all(Value::is_string) {
                tags.sort_by(|a, b| a.as_str().cmp(&b.as_str()));
                tags.dedup();
            }
        }
        for field in ["author_key", "series_id"] {
            if let Some(value) = capture.metadata.get_mut(field) {
                if let Some(number) = value.as_u64() {
                    *value = Value::String(number.to_string());
                }
            }
        }
        for field in ["create_date", "update_date"] {
            if let Some(value) = capture.metadata.get_mut(field) {
                if let Some(date) = value
                    .as_str()
                    .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                {
                    *value = serde_json::json!(date.timestamp_millis());
                }
            }
        }
        if capture.external_key.is_empty()
            || capture.provider.is_empty()
            || capture.kind == EntityKind::Collection
        {
            return Err(Error::Integrity("取得対象の識別が不正です".into()));
        }
        for state in capture.field_states.values() {
            if !matches!(
                state.as_str(),
                "known" | "unknown" | "restricted" | "uninterpretable"
            ) {
                return Err(Error::Integrity("項目の取得状態が不正です".into()));
            }
        }
        let mut slots = std::collections::HashSet::new();
        for media in &capture.media {
            if media.slot.is_empty() || !slots.insert(media.slot.as_str()) {
                return Err(Error::Integrity("画像の位置が空か重複しています".into()));
            }
        }
        let mut attachment_slots = std::collections::HashSet::new();
        for attachment in &capture.attachments {
            if attachment.slot.is_empty() || !attachment_slots.insert(attachment.slot.as_str()) {
                return Err(Error::Integrity("添付の位置が空か重複しています".into()));
            }
        }
        let baseline = {
            let conn = self.conn.lock().map_err(|_| Error::Busy)?;
            conn.query_row("SELECT c.snapshot_id FROM entity_current c JOIN external_identities e ON e.entity_id=c.entity_id WHERE e.provider=?1 AND e.kind=?2 AND e.external_key=?3",params![capture.provider,capture.kind.name(),capture.external_key],|r|r.get::<_,Vec<u8>>(0)).optional()?
        };
        let _writing = self.object_writes.read();
        // 保管の中で読み戻して確かめた結果を集め、登録前にもう一度読むことを避ける。
        let raw_prepared = capture.raw.store(&self.objects)?;
        let raw = raw_prepared.file.clone();
        let mut stored = Vec::new();
        let input_body = capture
            .body
            .as_ref()
            .map(|body| -> Result<StagedBody> {
                let prepared = self.store_bytes(body.storage_bytes()?.as_ref())?;
                let file = prepared.file.clone();
                stored.push(prepared);
                Ok(StagedBody {
                    file,
                    format: body.format(),
                    semantic: body.semantic_fingerprint()?,
                    text_length: body.text_content().chars().count() as u64,
                })
            })
            .transpose()?;
        let body = input_body.as_ref().filter(|_| {
            capture
                .field_states
                .get("body")
                .is_none_or(|state| state == "known")
        });
        if input_body.is_none()
            && capture
                .field_states
                .get("body")
                .is_some_and(|state| state == "known")
        {
            return Err(Error::Integrity(
                "取得済みの本文は、空の場合も本文として渡す必要があります".into(),
            ));
        }
        let media: Vec<_> = capture
            .media
            .iter()
            .map(|m| {
                Ok(StagedMedia {
                    slot: &m.slot,
                    role: &m.role,
                    source_key: &m.source_key,
                    source_url: &m.source_url,
                    quality: &m.quality,
                    original_name: &m.original_name,
                    mime_type: &m.mime_type,
                    file: match &m.bytes {
                        Some(source) => {
                            let prepared = source.store(&self.objects)?;
                            let file = prepared.file.clone();
                            stored.push(prepared);
                            Some(file)
                        }
                        None => None,
                    },
                })
            })
            .collect::<Result<_>>()?;
        let attachments: Vec<_> = capture
            .attachments
            .iter()
            .map(|a| {
                let prepared = a.bytes.store(&self.objects)?;
                let file = prepared.file.clone();
                stored.push(prepared);
                Ok((&a.slot, &a.original_name, &a.mime_type, file))
            })
            .collect::<Result<_>>()?;
        let request_bytes = serde_json::to_vec(&(
            "capture-request-v1",
            &capture.provider,
            &capture.external_key,
            capture.kind,
            &capture.route,
            capture.acquired_at,
            raw.id,
            &capture.metadata,
            &capture.field_states,
            input_body
                .as_ref()
                .map(|body| (&body.file, body.format, body.semantic)),
            &media,
            &attachments,
            // 移行の取り込みが分類を入れていた欄。要求の指紋を変えないよう null のまま残す。
            Option::<&str>::None,
        ))?;
        let request_bytes = if let Some(context) = &context {
            super::acquisitions::encode_manifest(context, request_bytes)?
        } else {
            request_bytes
        };
        let request_prepared = self.store_bytes(&request_bytes)?;
        let request_hash = request_prepared.file.id;
        // 復元検査・ファイル読み込みは DB の書き込みトランザクションより前に済ませてある。
        let mut prepared = vec![raw_prepared, request_prepared];
        prepared.extend(stored);
        before_commit();
        let mut conn = self.conn.lock().map_err(|_| Error::Busy)?;
        let tx = conn.transaction()?;
        let receipt = tx.query_row("SELECT entity_id,result_snapshot_id,created_revision,request_hash FROM acquisition_observations WHERE request_id=?1",[capture.request_id.as_bytes().as_slice()],|r|Ok((r.get::<_,Vec<u8>>(0)?,r.get::<_,Vec<u8>>(1)?,r.get::<_,bool>(2)?,r.get::<_,Vec<u8>>(3)?))).optional()?;
        if let Some((entity, snapshot, created, hash)) = receipt {
            if hash != request_hash.0 {
                return Err(Error::Integrity(REQUEST_REUSED.into()));
            }
            if let Some(context) = &context {
                let info = super::acquisitions::load_info(&tx, context.ticket.id)?;
                if info.state != super::AcquisitionState::Complete
                    || info.input_manifest != Some(request_hash)
                {
                    return Err(Error::Integrity("取得結果と完了記録が一致しません".into()));
                }
                match (&context.reader_bindings, &info.reader) {
                    (Some(bindings), Some(reader))
                        if reader.entity.as_bytes() == entity.as_slice()
                            && reader.snapshot.as_bytes() == snapshot.as_slice()
                            && reader.recipe == 1 =>
                    {
                        let plan =
                            Self::reader_bindings_from_conn(&tx, reader.entity, reader.snapshot)?;
                        if plan.bindings_hash != reader.bindings_hash || &plan.bindings != bindings
                        {
                            return Err(Error::Integrity(
                                "取得結果と読書用の完了記録が一致しません".into(),
                            ));
                        }
                    }
                    (None, None) => {}
                    _ => {
                        return Err(Error::Integrity(
                            "取得結果と読書用の完了記録が一致しません".into(),
                        ))
                    }
                }
            }
            return Ok(CaptureResult {
                entity_id: uuid(entity)?,
                snapshot_id: uuid(snapshot)?,
                created_revision: created,
            });
        }
        let now = chrono::Utc::now().timestamp_millis();
        if let Some(context) = &context {
            let info = super::acquisitions::load_info(&tx, context.ticket.id)?;
            if info.ticket != context.ticket
                || super::acquisitions::raw_parts(&tx, context.ticket.id)? != context.parts
            {
                return Err(Error::Integrity(
                    "保存の準備中に受信記録が変わりました。確認し直してください".into(),
                ));
            }
            match info.state {
                super::AcquisitionState::Pending => {}
                super::AcquisitionState::Cancelled => return Err(Error::Canceled),
                super::AcquisitionState::Superseded
                    if info.input_manifest == Some(request_hash) =>
                {
                    return Err(Error::Superseded)
                }
                _ => return Err(Error::Integrity("取得の状態と入力が一致しません".into())),
            }
            for file in &prepared {
                Self::register_file(&tx, file)?;
            }
            let mut inputs = vec![("raw", "", raw.id), ("request", "", request_hash)];
            if let Some(body) = &input_body {
                inputs.push(("body", "", body.file.id));
            }
            for item in &media {
                if let Some(file) = &item.file {
                    inputs.push(("media", item.slot, file.id));
                }
            }
            for (slot, _, _, file) in &attachments {
                inputs.push(("attachment", slot.as_str(), file.id));
            }
            for (role, slot, file) in inputs {
                tx.execute(
                    "INSERT INTO acquisition_inputs VALUES(?1,?2,?3,?4)",
                    params![
                        context.ticket.id.as_bytes().as_slice(),
                        role,
                        slot,
                        file.0.as_slice()
                    ],
                )?;
            }
            let (epoch,current,generation):(i64,Option<Vec<u8>>,Option<i64>)=tx.query_row("SELECT h.epoch,c.snapshot_id,c.generation FROM acquisition_heads h LEFT JOIN entity_current c ON c.entity_id=h.entity_id WHERE h.entity_id=?1",[context.ticket.entity.as_bytes().as_slice()],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
            let removed_during_reimport = context.ticket.route == "reimport"
                && context.ticket.base_snapshot.is_some()
                && !tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM library_items WHERE work_id=?1)",
                    [context.ticket.entity.as_bytes().as_slice()],
                    |row| row.get::<_, bool>(0),
                )?;
            if epoch != context.ticket.epoch
                || generation.unwrap_or(0) != context.ticket.base_generation
                || removed_during_reimport
                || current.as_deref()
                    != context
                        .ticket
                        .base_snapshot
                        .as_ref()
                        .map(|id| id.as_bytes().as_slice())
                || (context.ticket.route == super::ORIGINAL_IMAGE_ROUTE
                    && !super::acquisitions::work_is_on_shelf(&tx, context.ticket.entity)?)
            {
                tx.execute("UPDATE acquisition_attempts SET state='superseded',input_manifest_file_id=?2,finished_at=?3 WHERE id=?1",params![context.ticket.id.as_bytes().as_slice(),request_hash.0.as_slice(),now])?;
                tx.execute(
                    "UPDATE library_meta SET generation=generation+1 WHERE singleton=1",
                    [],
                )?;
                tx.commit()?;
                return Err(Error::Superseded);
            }
        } else {
            let reserved: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM acquisition_attempts WHERE id=?1)",
                [capture.request_id.as_bytes().as_slice()],
                |r| r.get(0),
            )?;
            if reserved {
                return Err(Error::Integrity(
                    "この要求 ID は開始済みの取得に予約されています".into(),
                ));
            }
        }
        let acquired_at = capture.acquired_at.unwrap_or(now);
        let entity = Self::relation_entity(
            &tx,
            &capture.provider,
            capture.kind,
            &capture.external_key,
            now,
        )?;
        let previous = tx.query_row("SELECT s.id,s.revision_id,s.metadata_json,s.body_file_id,s.field_states_json,s.body_format,s.body_semantic_hash,s.body_semantic_rule FROM entity_current c JOIN revision_snapshots s ON s.id=c.snapshot_id WHERE c.entity_id=?1",[entity.as_bytes().as_slice()],|r|Ok((r.get::<_,Vec<u8>>(0)?,r.get::<_,Vec<u8>>(1)?,r.get::<_,String>(2)?,StoredBody {file:r.get(3)?,format:r.get(5)?,semantic:r.get(6)?,rule:r.get(7)?},r.get::<_,String>(4)?))).optional()?;
        if context.is_none() && previous.as_ref().map(|p| &p.0) != baseline.as_ref() {
            return Err(Error::Integrity(
                "保存の準備中に別の取得が確定しました。最新の状態で比較し直してください".into(),
            ));
        }
        let mut merged: BTreeMap<String, Value> = previous
            .as_ref()
            .map(|p| serde_json::from_str(&p.2))
            .transpose()?
            .unwrap_or_default();
        let mut states: BTreeMap<String, String> = previous
            .as_ref()
            .map(|p| serde_json::from_str(&p.4))
            .transpose()?
            .unwrap_or_default();
        let mut changed = previous.is_none();
        for (key, value) in &capture.metadata {
            if capture.field_states.get(key).is_some_and(|s| s != "known") {
                continue;
            }
            if SOURCE_FIELDS_V1.contains(&key.as_str())
                && merged.get(key).is_some_and(|old| {
                    super::integrity::source_field_v1(key, old)
                        != super::integrity::source_field_v1(key, value)
                })
            {
                changed = true;
            }
            merged.insert(key.clone(), value.clone());
            states.insert(key.clone(), "known".into());
        }
        for (key, state) in &capture.field_states {
            if !merged.contains_key(key)
                && (state == "known" || states.get(key).is_none_or(|old| old != "known"))
            {
                states.insert(key.clone(), state.clone());
            }
        }
        if previous
            .as_ref()
            .is_some_and(|p| !(1..=super::body::BODY_SEMANTIC_RULE).contains(&p.3.rule))
        {
            return Err(Error::Unsupported(
                "本文の比較規則に対応していません".into(),
            ));
        }
        // 前の版の本文は、記録した規則のまま書き換えず、今の規則にそろえてから比べる。
        let previous_semantic = match &previous {
            Some(p) if p.3.semantic.is_some() => {
                self.body_semantic_now(&tx, entity, uuid(p.0.clone())?)?
            }
            _ => None,
        };
        let previous_body = previous_semantic.as_ref().map(|f| f.0.as_slice());
        let filling_pixiv_images = context
            .as_ref()
            .is_some_and(|c| c.pixiv_interpretation == Some(1))
            && previous_body.zip(body).is_some_and(|(old, next)| {
                next.format == BodyFormat::PixivText && old == next.semantic.0
            });
        // 同じ本文が宣言していた画像の追加だけを補完にする。保存名だけの余分な画像は含めない。
        let mut filled_image_slots = context
            .as_ref()
            .filter(|_| filling_pixiv_images)
            .and_then(|c| c.reader_bindings.as_ref())
            .into_iter()
            .flatten()
            .filter_map(|b| match &b.resource {
                Some(super::ResourceReference::Media { slot }) => Some(slot.as_str()),
                _ => None,
            })
            .collect::<std::collections::BTreeSet<_>>();
        if filling_pixiv_images {
            let references = capture
                .body
                .as_ref()
                .map(SourceBody::asset_references)
                .transpose()?
                .unwrap_or_default();
            for next in &media {
                if next
                    .source_url
                    .as_deref()
                    .is_some_and(super::is_pixiv_placeholder_image)
                    && (next.role == "cover"
                        || references.iter().any(|reference| {
                            reference.is_image()
                                && super::source_bindings::source_matches(
                                    capture.body.as_ref().unwrap(),
                                    reference,
                                    next.original_name,
                                    next.source_url.as_deref(),
                                )
                        }))
                {
                    // 案内画像を新しく保持しても、作者が画像を追加したことにはならない。
                    filled_image_slots.insert(next.slot);
                }
            }
        }
        if let (Some(old), Some(next)) = (previous_body, body.as_ref()) {
            if old != next.semantic.0 {
                changed = true;
            }
        }
        let body_id = body
            .map(|b| b.file.id.0.to_vec())
            .or_else(|| previous.as_ref().and_then(|p| p.3.file.clone()));
        let body_format = body
            .map(|b| b.format.name().to_owned())
            .or_else(|| previous.as_ref().and_then(|p| p.3.format.clone()));
        let body_semantic = body
            .map(|b| b.semantic.0.to_vec())
            .or_else(|| previous.as_ref().and_then(|p| p.3.semantic.clone()));
        let body_rule = match (body, &previous) {
            (None, Some(p)) => p.3.rule,
            _ => super::body::BODY_SEMANTIC_RULE,
        };
        if body_id.is_some() {
            states.insert("body".into(), "known".into());
        }
        // 画像の取得品質は変化の理由にしない。同じ slot の取得元識別が変わったときだけ改稿。
        let mut identities = BTreeMap::<String, Option<String>>::new();
        if let Some(previous) = &previous {
            let old_snapshot = &previous.0;
            let mut stmt = tx.prepare("SELECT s.slot,m.source_key FROM snapshot_media s JOIN source_media m ON m.id=s.media_id WHERE s.snapshot_id=?1 ORDER BY s.slot")?;
            for row in stmt.query_map([old_snapshot], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
            })? {
                let (slot, key) = row?;
                identities.insert(slot, key);
            }
            for next in &media {
                if let Some(key) = next.source_key.as_ref() {
                    let old: Option<Option<String>> = tx.query_row("SELECT m.source_key FROM snapshot_media s JOIN source_media m ON m.id=s.media_id WHERE s.snapshot_id=?1 AND s.slot=?2",params![old_snapshot,next.slot],|r|r.get(0)).optional()?;
                    if old.flatten().is_some_and(|old| {
                        old != *key
                            && !(filling_pixiv_images
                                && old
                                    .strip_prefix("url:v1:pixiv:")
                                    .is_some_and(super::is_pixiv_placeholder_image))
                    }) {
                        changed = true;
                    }
                }
            }
        }
        if capture
            .field_states
            .get("media")
            .is_some_and(|s| s == "known")
        {
            let previously_complete = previous
                .as_ref()
                .map(|p| serde_json::from_str::<BTreeMap<String, String>>(&p.4))
                .transpose()?
                .is_some_and(|s| s.get("media").is_some_and(|v| v == "known"));
            if previously_complete
                && (identities.keys().any(|slot| !slots.contains(slot.as_str()))
                    || slots.iter().any(|slot| {
                        !identities.contains_key(*slot) && !filled_image_slots.contains(slot)
                    }))
            {
                changed = true;
            }
            identities.retain(|slot, _| slots.contains(slot.as_str()));
        }
        for media in &media {
            identities.insert(media.slot.to_string(), media.source_key.clone());
        }
        let mut attachment_identity = BTreeMap::<String, Vec<u8>>::new();
        if let Some(previous) = &previous {
            let mut stmt = tx.prepare(
                "SELECT slot,file_id FROM snapshot_files WHERE snapshot_id=?1 ORDER BY slot",
            )?;
            for row in stmt.query_map([&previous.0], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
            })? {
                let (slot, file) = row?;
                attachment_identity.insert(slot, file);
            }
            for (slot, _, _, file) in &attachments {
                if attachment_identity
                    .get(slot.as_str())
                    .is_some_and(|old| old.as_slice() != file.id.0)
                {
                    changed = true;
                }
            }
        }
        if capture
            .field_states
            .get("attachments")
            .is_some_and(|s| s == "known")
        {
            // FANBOX の本文には添付の宣言も含まれる。同じ本文のまま増えた実体は補完。
            // 既存ファイルの差し替え・削除や、本文と既知の項目の変更は通常どおり改稿にする。
            let filling_declared_files = context.as_ref().is_some_and(|c| c.asset_repair.is_some())
                && capture.kind == EntityKind::Work
                && capture.provider == "fanbox"
                && previous_body.zip(body).is_some_and(|(old, next)| {
                    next.format == BodyFormat::FanboxBody && old == next.semantic.0
                });
            let previously_complete = previous
                .as_ref()
                .map(|p| serde_json::from_str::<BTreeMap<String, String>>(&p.4))
                .transpose()?
                .is_some_and(|s| s.get("attachments").is_some_and(|v| v == "known"));
            if previously_complete
                && (attachment_identity
                    .keys()
                    .any(|slot| !attachment_slots.contains(slot.as_str()))
                    || attachment_slots
                        .iter()
                        .any(|slot| !attachment_identity.contains_key(*slot))
                        && !filling_declared_files)
            {
                changed = true;
            }
            attachment_identity.retain(|slot, _| attachment_slots.contains(slot.as_str()));
        }
        for (slot, _, _, file) in &attachments {
            attachment_identity.insert(slot.to_string(), file.id.0.to_vec());
        }
        if changed && previous_body.is_some() && body.is_none() {
            return Err(Error::Integrity(
                "取得元の変更を確定する前に本文の再取得が必要です".into(),
            ));
        }
        for file in &prepared {
            Self::register_file(&tx, file)?;
        }
        // 保存状態に差がなければ、取得記録を残して候補の構築だけを巻き戻す。
        tx.execute_batch("SAVEPOINT snapshot_publication")?;
        let revision = if changed {
            let id = LibraryId::now_v7();
            let ordinal: i64 = tx.query_row(
                "SELECT coalesce(max(ordinal),0)+1 FROM source_revisions WHERE entity_id=?1",
                [entity.as_bytes().as_slice()],
                |r| r.get(0),
            )?;
            // 取り直して欠けを埋めた版（`repair`）は作者の改稿に数えない。新しく取得した版は
            // 取得元の改稿として記録する。
            tx.execute(
                "INSERT INTO source_revisions(id,entity_id,ordinal,discovered_at,repair) VALUES(?1,?2,?3,?4,0)",
                params![
                    id.as_bytes().as_slice(),
                    entity.as_bytes().as_slice(),
                    ordinal,
                    acquired_at,
                ],
            )?;
            id
        } else {
            uuid(previous.as_ref().unwrap().1.clone())?
        };
        let semantic = Fingerprint::of(b"unpublished");
        // 仮の値は公開前に、継承したものも含む実際の全参照から作り直す。
        let manifest = Fingerprint::of(b"unpublished");
        let snapshot = LibraryId::now_v7();
        let sequence: i64 = tx.query_row(
            "SELECT coalesce(max(sequence),0)+1 FROM revision_snapshots WHERE entity_id=?1",
            [entity.as_bytes().as_slice()],
            |r| r.get(0),
        )?;
        tx.execute("INSERT INTO revision_snapshots(id,entity_id,revision_id,metadata_json,field_states_json,body_file_id,interpretation_version,semantic_rule,semantic_hash,manifest_hash,created_at,sequence,body_format,body_semantic_hash,body_semantic_rule) VALUES(?1,?2,?3,?4,?5,?6,1,1,?7,?8,?9,?10,?11,?12,?13)",params![snapshot.as_bytes().as_slice(),entity.as_bytes().as_slice(),revision.as_bytes().as_slice(),serde_json::to_string(&merged)?,serde_json::to_string(&states)?,body_id,semantic.0.as_slice(),manifest.0.as_slice(),acquired_at,sequence,body_format,body_semantic,body_rule])?;
        let observation = LibraryId::now_v7();
        let insert_observation = |result_snapshot: LibraryId| -> Result<()> {
            tx.execute("INSERT INTO acquisition_observations(id,entity_id,request_id,request_hash,acquired_at,recorded_at,route,status,raw_file_id,result_snapshot_id,created_revision,body_file_id,body_format) VALUES(?1,?2,?3,?4,?5,?6,?7,'available',?8,?9,?10,?11,?12)",params![observation.as_bytes().as_slice(),entity.as_bytes().as_slice(),capture.request_id.as_bytes().as_slice(),request_hash.0.as_slice(),acquired_at,now,capture.route,raw.id.0.as_slice(),result_snapshot.as_bytes().as_slice(),changed,input_body.as_ref().map(|b|b.file.id.0.to_vec()),input_body.as_ref().map(|b|b.format.name())])?;
            Ok(())
        };
        if let Some(previous) = &previous {
            let old = &previous.0;
            tx.execute("INSERT INTO snapshot_media SELECT ?1,slot,role,media_id,rendition_id,original_name FROM snapshot_media WHERE snapshot_id=?2",params![snapshot.as_bytes().as_slice(),old])?;
            let mut statement=tx.prepare("SELECT slot,file_id,original_name,mime_type,role FROM snapshot_files WHERE snapshot_id=?1 ORDER BY slot")?;
            let rows = statement
                .query_map([old], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Vec<u8>>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            drop(statement);
            for (slot, file, name, mime, role) in rows {
                tx.execute(
                    "INSERT INTO snapshot_files VALUES(?1,?2,?3,?4,?5,?6,?7)",
                    params![
                        LibraryId::now_v7().as_bytes().as_slice(),
                        snapshot.as_bytes().as_slice(),
                        slot,
                        file,
                        name,
                        mime,
                        role
                    ],
                )?;
            }
        }
        if capture
            .field_states
            .get("attachments")
            .is_some_and(|s| s == "known")
        {
            let mut stmt = tx.prepare("SELECT slot FROM snapshot_files WHERE snapshot_id=?1")?;
            let slots = stmt
                .query_map([snapshot.as_bytes().as_slice()], |r| r.get::<_, String>(0))?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            drop(stmt);
            for slot in slots {
                if !attachment_slots.contains(slot.as_str()) {
                    tx.execute(
                        "DELETE FROM snapshot_files WHERE snapshot_id=?1 AND slot=?2",
                        params![snapshot.as_bytes().as_slice(), slot],
                    )?;
                }
            }
        }
        for (slot, name, mime, file) in &attachments {
            tx.execute("INSERT INTO snapshot_files VALUES(?1,?2,?3,?4,?5,?6,'attachment') ON CONFLICT(snapshot_id,slot) DO UPDATE SET file_id=excluded.file_id,original_name=excluded.original_name,mime_type=excluded.mime_type",params![LibraryId::now_v7().as_bytes().as_slice(),snapshot.as_bytes().as_slice(),slot,file.id.0.as_slice(),name,mime])?;
        }
        Self::snapshot_relations(&tx, snapshot, &capture.provider, &merged, now)?;
        if capture
            .field_states
            .get("media")
            .is_some_and(|s| s == "known")
        {
            let mut stmt = tx.prepare("SELECT slot FROM snapshot_media WHERE snapshot_id=?1")?;
            let old_slots = stmt
                .query_map([snapshot.as_bytes().as_slice()], |r| r.get::<_, String>(0))?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            drop(stmt);
            for slot in old_slots {
                if !slots.contains(slot.as_str()) {
                    tx.execute(
                        "DELETE FROM snapshot_media WHERE snapshot_id=?1 AND slot=?2",
                        params![snapshot.as_bytes().as_slice(), slot],
                    )?;
                }
            }
        }
        for next in &media {
            if next.source_key.is_none() && next.file.is_none() {
                let saved:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM snapshot_media WHERE snapshot_id=?1 AND slot=?2 AND role=?3 AND rendition_id IS NOT NULL)",params![snapshot.as_bytes().as_slice(),next.slot,next.role],|r|r.get(0))?;
                if saved {
                    continue;
                }
            }
            let known = match next.source_key {
                Some(key)=>tx.query_row("SELECT id FROM source_media WHERE provider=?1 AND kind=?2 AND source_key=?3 AND identity_rule=1",params![capture.provider,next.role,key],|r|r.get::<_,Vec<u8>>(0)).optional()?,
                None=>None,
            };
            let media_id = match (known, next.source_key) {
                (Some(id), _) => uuid(id)?,
                (None, Some(key)) => source_id(&tx, "media", &[&capture.provider, next.role, key])?,
                (None, None) => LibraryId::now_v7(),
            };
            tx.execute(
                "INSERT OR IGNORE INTO source_media VALUES(?1,?2,?3,?4,1)",
                params![
                    media_id.as_bytes().as_slice(),
                    capture.provider,
                    next.role,
                    next.source_key
                ],
            )?;
            let rendition = if let Some(file) = &next.file {
                let existing: Option<Vec<u8>> = tx.query_row(
                    "SELECT id FROM media_renditions WHERE media_id=?1 AND file_id=?2 AND mime_type=?3 AND quality=?4 AND width IS NULL AND height IS NULL",
                    params![media_id.as_bytes().as_slice(),file.id.0.as_slice(),next.mime_type,next.quality], |r| r.get(0),
                ).optional()?;
                let rendition = match existing {
                    Some(id) => uuid(id)?,
                    None => {
                        let id = LibraryId::now_v7();
                        tx.execute("INSERT INTO media_renditions(id,media_id,file_id,mime_type,quality) VALUES(?1,?2,?3,?4,?5)",params![id.as_bytes().as_slice(),media_id.as_bytes().as_slice(),file.id.0.as_slice(),next.mime_type,next.quality])?;
                        id
                    }
                };
                tx.execute(
                    "INSERT INTO media_observations VALUES(?1,?2,?3,?4,?5)",
                    params![
                        LibraryId::now_v7().as_bytes().as_slice(),
                        rendition.as_bytes().as_slice(),
                        next.source_url,
                        acquired_at,
                        capture.route
                    ],
                )?;
                Some(rendition.as_bytes().to_vec())
            } else {
                tx.query_row("SELECT rendition_id FROM snapshot_media WHERE snapshot_id=?1 AND slot=?2 AND media_id=?3",params![snapshot.as_bytes().as_slice(),next.slot,media_id.as_bytes().as_slice()],|r|r.get::<_,Option<Vec<u8>>>(0)).optional()?.flatten()
            };
            // 同じ画像の確認済み原寸を縮小版で置き換えない。
            let preferred =
                super::renditions::prefer_saved_quality(&tx, media_id, rendition.as_deref())?;
            let (rendition, name) = match preferred {
                Some((id, name)) => (Some(id), name),
                None if next.file.is_none() && rendition.is_some() => {
                    let name:Option<String>=tx.query_row("SELECT original_name FROM snapshot_media WHERE snapshot_id=?1 AND slot=?2 AND media_id=?3",params![snapshot.as_bytes().as_slice(),next.slot,media_id.as_bytes().as_slice()],|r|r.get(0)).optional()?;
                    (
                        rendition,
                        name.unwrap_or_else(|| next.original_name.to_owned()),
                    )
                }
                None => (rendition, next.original_name.to_owned()),
            };
            tx.execute("INSERT INTO snapshot_media VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(snapshot_id,slot) DO UPDATE SET role=excluded.role,media_id=excluded.media_id,rendition_id=excluded.rendition_id,original_name=excluded.original_name",params![snapshot.as_bytes().as_slice(),next.slot,next.role,media_id.as_bytes().as_slice(),rendition,name])?;
        }
        if context.is_some() && !changed {
            if let Some(previous) = &previous {
                let old = uuid(previous.0.clone())?;
                if super::saved_state::fingerprint(&tx, snapshot)?
                    == super::saved_state::fingerprint(&tx, old)?
                {
                    tx.execute_batch(
                        "ROLLBACK TO snapshot_publication; RELEASE snapshot_publication;",
                    )?;
                    insert_observation(old)?;
                    // 棚から外した作品は、中身が同じでも保存し直せば棚に戻す。
                    if capture.kind == EntityKind::Work
                        && tx.execute("INSERT INTO library_items(work_id,added_at,generation) VALUES(?1,?2,1) ON CONFLICT(work_id) DO NOTHING",params![entity.as_bytes().as_slice(),acquired_at])? > 0
                    {
                        self.refresh_work_list(&tx, entity)?;
                    }
                    let result = CaptureResult {
                        entity_id: entity,
                        snapshot_id: old,
                        created_revision: false,
                    };
                    self.prepare_capture_reader(&tx, &result, context.as_ref())?;
                    Self::finish_capture(
                        &tx,
                        &result,
                        capture.request_id,
                        observation,
                        request_hash,
                        now,
                        context.as_ref(),
                    )?;
                    tx.commit()?;
                    return Ok(result);
                }
            }
        }
        tx.execute_batch("RELEASE snapshot_publication")?;
        insert_observation(snapshot)?;
        tx.execute(
            "INSERT INTO snapshot_observations VALUES(?1,?2,?3)",
            params![
                entity.as_bytes().as_slice(),
                snapshot.as_bytes().as_slice(),
                observation.as_bytes().as_slice()
            ],
        )?;
        if let Some(previous) = &previous {
            tx.execute("INSERT OR IGNORE INTO snapshot_observations SELECT entity_id,?1,observation_id FROM snapshot_observations WHERE snapshot_id=?2",params![snapshot.as_bytes().as_slice(),previous.0])?;
        }
        let (semantic, manifest) = super::integrity::snapshot_fingerprints(&tx, snapshot)?;
        tx.execute(
            "UPDATE revision_snapshots SET semantic_hash=?2,manifest_hash=?3,published=1 WHERE id=?1",
            params![snapshot.as_bytes().as_slice(),semantic.0.as_slice(), manifest.0.as_slice()],
        )?;
        tx.execute("INSERT INTO entity_current(entity_id,snapshot_id,generation) VALUES(?1,?2,1) ON CONFLICT(entity_id) DO UPDATE SET snapshot_id=excluded.snapshot_id,generation=generation+1",params![entity.as_bytes().as_slice(),snapshot.as_bytes().as_slice()])?;
        if capture.kind == EntityKind::Work {
            if let Some(content_type) = merged
                .get("content_type")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                tx.execute(
                    "UPDATE works SET content_type=?2 WHERE id=?1",
                    params![entity.as_bytes().as_slice(), content_type],
                )?;
            }
            tx.execute("INSERT INTO library_items(work_id,added_at,generation) VALUES(?1,?2,1) ON CONFLICT(work_id) DO NOTHING",params![entity.as_bytes().as_slice(),acquired_at])?;
            // 補完を試した記録は今の版でだけ効く。版が進んだら前の版の記録は要らない。
            super::repair_attempts::forget_other_versions(&tx, entity, snapshot)?;
            // 本文の文字数は本文ファイルだけで決まる。引き継いだ本文は前に数えた値を使う。
            if let Some(body) = body {
                tx.execute(
                    "INSERT OR IGNORE INTO body_text_stats(file_id,text_length) VALUES(?1,?2)",
                    params![body.file.id.0.as_slice(), sql_size(body.text_length)?],
                )?;
            }
            self.refresh_work_list(&tx, entity)?;
        }
        let result = CaptureResult {
            entity_id: entity,
            snapshot_id: snapshot,
            created_revision: changed,
        };
        self.prepare_capture_reader(&tx, &result, context.as_ref())?;
        Self::finish_capture(
            &tx,
            &result,
            capture.request_id,
            observation,
            request_hash,
            now,
            context.as_ref(),
        )?;
        tx.commit()?;
        Ok(result)
    }

    fn prepare_capture_reader(
        &self,
        tx: &Transaction<'_>,
        result: &CaptureResult,
        context: Option<&super::acquisitions::CompletionContext>,
    ) -> Result<()> {
        let Some(context) = context else {
            return Ok(());
        };
        let Some(bindings) = &context.reader_bindings else {
            return Ok(());
        };
        let plan = self.publish_reader_bindings_in_tx(
            tx,
            result.entity_id,
            result.snapshot_id,
            bindings.clone(),
        )?;
        tx.execute("INSERT INTO acquisition_reader_outputs(attempt_id,entity_id,snapshot_id,recipe,bindings_hash) VALUES(?1,?2,?3,1,?4)",params![context.ticket.id.as_bytes().as_slice(),result.entity_id.as_bytes().as_slice(),result.snapshot_id.as_bytes().as_slice(),plan.bindings_hash.0.as_slice()])?;
        Ok(())
    }

    fn finish_capture(
        tx: &Transaction<'_>,
        result: &CaptureResult,
        request: LibraryId,
        observation: LibraryId,
        request_hash: Fingerprint,
        now: i64,
        context: Option<&super::acquisitions::CompletionContext>,
    ) -> Result<()> {
        tx.execute(
            "UPDATE library_meta SET generation=generation+1 WHERE singleton=1",
            [],
        )?;
        if let Some(context) = context {
            if result.entity_id != context.ticket.entity {
                return Err(Error::Integrity(
                    "取得開始の対象と保存対象が一致しません".into(),
                ));
            }
            tx.execute("UPDATE acquisition_attempts SET state='complete',input_manifest_file_id=?2,observation_id=?3,result_snapshot_id=?4,finished_at=?5 WHERE id=?1",params![context.ticket.id.as_bytes().as_slice(),request_hash.0.as_slice(),observation.as_bytes().as_slice(),result.snapshot_id.as_bytes().as_slice(),now])?;
            if let Some(checked_at) = context.profile_checked_at {
                tx.execute("INSERT INTO source_entity_state(entity_id,last_checked_at,last_fetched_at) VALUES(?1,?2,?2) ON CONFLICT(entity_id) DO UPDATE SET last_checked_at=max(coalesce(last_checked_at,excluded.last_checked_at),excluded.last_checked_at),last_fetched_at=max(coalesce(last_fetched_at,excluded.last_fetched_at),excluded.last_fetched_at)",params![result.entity_id.as_bytes().as_slice(),checked_at])?;
            }
            if let Some(observation) = &context.asset_repair {
                super::asset_repairs::record(tx, result, request, observation, now)?;
            }
        }
        tx.execute("INSERT INTO outbox(request_id,entity_id,operation,payload_json,created_at) VALUES(?1,?2,'capture',?3,?4)",params![request.as_bytes().as_slice(),result.entity_id.as_bytes().as_slice(),serde_json::to_string(result)?,now])?;
        Ok(())
    }

    pub(crate) fn relation_entity(
        tx: &Transaction<'_>,
        provider: &str,
        kind: EntityKind,
        key: &str,
        now: i64,
    ) -> Result<LibraryId> {
        if let Some(found)=tx.query_row("SELECT entity_id FROM external_identities WHERE provider=?1 AND kind=?2 AND external_key=?3",params![provider,kind.name(),key],|r|r.get::<_,Vec<u8>>(0)).optional()? {
            return uuid(found);
        }
        let id = source_id(tx, kind.name(), &[provider, key])?;
        tx.execute(
            "INSERT INTO entities(id,kind,created_at) VALUES(?1,?2,?3)",
            params![id.as_bytes().as_slice(), kind.name(), now],
        )?;
        tx.execute(
            "INSERT INTO external_identities VALUES(?1,?2,?3,?4)",
            params![provider, kind.name(), key, id.as_bytes().as_slice()],
        )?;
        match kind {
            EntityKind::Work => {
                tx.execute(
                    "INSERT INTO works(id,content_type) VALUES(?1,'unknown')",
                    [id.as_bytes().as_slice()],
                )?;
            }
            EntityKind::Person => {
                tx.execute(
                    "INSERT INTO people(id) VALUES(?1)",
                    [id.as_bytes().as_slice()],
                )?;
            }
            EntityKind::Series => {
                tx.execute(
                    "INSERT INTO series(id) VALUES(?1)",
                    [id.as_bytes().as_slice()],
                )?;
            }
            _ => return Err(Error::Integrity("関係先の種類が不正です".into())),
        }
        Ok(id)
    }

    fn snapshot_relations(
        tx: &Transaction<'_>,
        snapshot: LibraryId,
        provider: &str,
        metadata: &BTreeMap<String, Value>,
        now: i64,
    ) -> Result<()> {
        let key = |name: &str| {
            metadata
                .get(name)
                .and_then(|v| {
                    v.as_str()
                        .map(str::to_owned)
                        .or_else(|| v.as_u64().map(|n| n.to_string()))
                })
                .filter(|s| !s.is_empty() && s != "0")
        };
        if let Some(key) = key("author_key") {
            let person = Self::relation_entity(tx, provider, EntityKind::Person, &key, now)?;
            let name = metadata
                .get("author_name")
                .and_then(Value::as_str)
                .unwrap_or("");
            let role = metadata
                .get("author_role")
                .and_then(Value::as_str)
                .unwrap_or(if provider == "fanbox" {
                    "creator"
                } else {
                    "author"
                });
            tx.execute(
                "INSERT INTO snapshot_people VALUES(?1,?2,?3,?4)",
                params![
                    snapshot.as_bytes().as_slice(),
                    person.as_bytes().as_slice(),
                    role,
                    name
                ],
            )?;
        }
        if let Some(key) = key("series_id") {
            let series = Self::relation_entity(tx, provider, EntityKind::Series, &key, now)?;
            let title = metadata
                .get("series_title")
                .and_then(Value::as_str)
                .unwrap_or("");
            tx.execute(
                "INSERT INTO snapshot_series VALUES(?1,?2,?3,?4)",
                params![
                    snapshot.as_bytes().as_slice(),
                    series.as_bytes().as_slice(),
                    title,
                    metadata.get("series_position").and_then(Value::as_i64)
                ],
            )?;
        }
        if let Some(tags) = metadata.get("tags").and_then(Value::as_array) {
            for name in tags.iter().filter_map(Value::as_str) {
                tx.execute(
                    "INSERT INTO tags VALUES(?1,?2,?3) ON CONFLICT(provider,name) DO NOTHING",
                    params![
                        source_id(tx, "tag", &[provider, name])?
                            .as_bytes()
                            .as_slice(),
                        provider,
                        name
                    ],
                )?;
                let tag: Vec<u8> = tx.query_row(
                    "SELECT id FROM tags WHERE provider=?1 AND name=?2",
                    params![provider, name],
                    |r| r.get(0),
                )?;
                tx.execute(
                    "INSERT OR IGNORE INTO snapshot_tags VALUES(?1,?2)",
                    params![snapshot.as_bytes().as_slice(), tag],
                )?;
            }
        }
        Ok(())
    }

    /// 棚に入っている作品の数。
    pub(crate) fn item_count(&self) -> Result<u64> {
        let count: i64 =
            self.reader()?
                .query_row("SELECT count(*) FROM library_items", [], |r| r.get(0))?;
        Ok(u64::try_from(count).unwrap_or(0))
    }

    pub fn works(&self, limit: usize) -> Result<Vec<WorkSummary>> {
        let conn = self.reader()?;
        let mut stmt = conn.prepare("SELECT work_id,snapshot_id,title,author_name,text_length,logical_size,published_at FROM work_current_projection ORDER BY title,work_id LIMIT ?1")?;
        let rows = stmt.query_map([limit.min(1000) as i64], |r| {
            Ok((
                r.get::<_, Vec<u8>>(0)?,
                r.get::<_, Vec<u8>>(1)?,
                r.get(2)?,
                r.get(3)?,
                read_size(r, 4)?,
                read_size(r, 5)?,
                r.get(6)?,
            ))
        })?;
        rows.map(|row| {
            let (id, snapshot_id, title, author_name, text_length, logical_size, published_at) =
                row?;
            Ok(WorkSummary {
                id: uuid(id)?,
                snapshot_id: uuid(snapshot_id)?,
                title,
                author_name,
                text_length,
                logical_size,
                published_at,
            })
        })
        .collect()
    }

    /// 全ファイルを復元して確かめる。棚の大きさに比例して時間がかかるので、
    /// 書き込み用の接続をふさがず、一ファイルごとに読み取りを手放す。
    pub fn verify(&self) -> Result<u64> {
        self.verify_scoped(VerifyScope {
            previous: None,
            canceled: &|| false,
        })
        .map(|(count, _)| count)
    }

    /// 別の写しへ使い回せる実体を調べる。`turn` は写しや送信の識別子（UUID v7）で、中身まで
    /// 読み直す組をその末尾の乱数で選ぶ。同じ識別子なら同じ組になる。
    pub fn reusable_objects(&self, turn: LibraryId) -> Result<ReusableObjects> {
        let stored = self.objects.stored_sizes()?;
        let conn = self.reader()?;
        let mut statement = conn.prepare("SELECT chunk_id,stored_size FROM chunk_storage")?;
        let mut rows = statement.query([])?;
        let mut intact = HashSet::with_capacity(stored.len());
        while let Some(row) = rows.next()? {
            let id = Fingerprint(row.get(0)?);
            if stored.get(&id) == Some(&read_size(row, 1)?) {
                intact.insert(id);
            }
        }
        Ok(ReusableObjects {
            objects: self.objects.clone(),
            intact,
            slice: turn.as_bytes()[15] % RECHECK_SLICES,
        })
    }

    /// `verify` と同じ検査をする。`scope.previous` を渡すと、構成が前の写しと同じで新しい実体を
    /// 含まないファイルは中身を読み直さず、台帳の行まで同じ本文・取得の記録・読書用の対応も
    /// 確かめ直さない（台帳そのものの検査と、実体の有無は省かない）。
    /// 全部のファイルの数と、読み直したファイルの数を返す。
    pub(crate) fn verify_scoped(&self, scope: VerifyScope<'_>) -> Result<(u64, u64)> {
        let previous = scope.previous;
        let mut lap = {
            let mut last = std::time::Instant::now();
            move |step: &str| {
                log::info!("ライブラリの検査: {step}（{:?}）", last.elapsed());
                last = std::time::Instant::now();
            }
        };
        let _turn = self.storage_gate.lock().map_err(|_| Error::Busy)?;
        let conn = self.reader()?;
        let unsealed: i64 = conn.query_row(
            "SELECT (SELECT count(*) FROM content_files WHERE sealed=0)+(SELECT count(*) FROM revision_snapshots WHERE published=0)+(SELECT count(*) FROM edit_revisions WHERE sealed=0)",
            [],
            |r| r.get(0),
        )?;
        if unsealed != 0 {
            return Err(Error::Integrity("未確定の保存記録があります".into()));
        }
        let fk: Option<String> = conn
            .query_row("PRAGMA foreign_key_check", [], |r| r.get(0))
            .optional()?;
        if let Some(table) = fk {
            return Err(Error::Integrity(format!("外部キー違反: {table}")));
        }
        let check: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        if check != "ok" {
            return Err(Error::Integrity(check));
        }
        let ids = conn
            .prepare("SELECT id FROM content_files")?
            .query_map([], |r| r.get::<_, Vec<u8>>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        drop(conn);
        lap("台帳");
        let stored = previous
            .map(|_| self.objects.stored_sizes())
            .transpose()?
            .unwrap_or_default();
        let shares = piep_storage::in_shares(&ids, |ids| {
            let mut same = Vec::new();
            for id in ids {
                scope.check()?;
                let id: [u8; 32] = id
                    .as_slice()
                    .try_into()
                    .map_err(|_| Error::Integrity("ファイル ID が不正です".into()))?;
                // 確定済みのファイルの構成は変わらない。復元の間は DB を読み続けない。
                let file = Self::file_from_conn(&*self.reader()?, Fingerprint(id))?;
                let unchanged = match previous {
                    Some((before, fresh)) => {
                        !file.chunks.iter().any(|chunk| fresh.contains(&chunk.id))
                            && Self::file_from_conn(&*before.reader()?, file.id)
                                .is_ok_and(|old| old == file)
                    }
                    None => false,
                };
                if !unchanged {
                    self.objects.verify(&file)?;
                    continue;
                }
                if let Some(chunk) = file.chunks.iter().find(|c| !stored.contains_key(&c.id)) {
                    return Err(Error::Integrity(format!(
                        "ファイルの実体がありません: {}",
                        chunk.id
                    )));
                }
                same.push(file.id);
            }
            Ok(same)
        })?;
        let count = ids.len() as u64;
        let same: HashSet<Fingerprint> = shares.into_iter().flatten().collect();
        let read = count - same.len() as u64;
        let scope = VerifyScope {
            previous: previous.map(|(library, _)| (library, &same)),
            ..scope
        };
        lap("ファイル");
        let conn = self.reader()?;
        self.verify_edit_documents(&conn)?;
        self.verify_source_bodies(&conn, scope)?;
        lap("本文");
        self.verify_work_list(&conn)?;
        self.verify_reading_positions(&conn)?;
        drop(conn);
        lap("一覧と読書位置");
        self.verify_acquisitions(scope)?;
        lap("取得の記録");
        let conn = self.reader()?;
        super::repair_attempts::verify(&conn)?;
        self.verify_asset_repairs(&conn)?;
        super::source_state::verify_source_state(&conn)?;
        super::searches::verify_searches(&conn)?;
        lap("取得元の状態");
        self.verify_reader_bindings(&conn, scope)?;
        lap("読書用の対応");
        self.verify_execution_payloads(&conn)?;
        drop(conn);
        scope.check()?;
        super::integrity::verify_snapshots(self)?;
        lap("保存版");
        Ok((count, read))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_reader_kept_open_is_listed_with_where_it_was_taken_and_is_reported_once() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        assert!(library.loans.open().is_empty());
        let line = line!() + 1;
        let reader = library.reader().unwrap();
        let open = library.loans.open();
        assert_eq!(open.len(), 1);
        // 借りた場所は `reader` の中ではなく、呼んだ所を指す。
        assert!(open[0].place.file().ends_with("repository.rs"));
        assert_eq!(open[0].place.line(), line);
        assert_eq!(
            open[0].thread,
            std::thread::current().name().unwrap_or_default()
        );
        // 長く借りたものは一度だけ出す。
        assert_eq!(library.loans.newly_long(std::time::Duration::ZERO).len(), 1);
        assert!(library
            .loans
            .newly_long(std::time::Duration::ZERO)
            .is_empty());
        drop(reader);
        assert!(library.loans.open().is_empty());
        // 返した接続を使い回しても、借りるたびに載り、返すと消える。
        let again = library.reader().unwrap();
        assert_eq!(library.loans.open().len(), 1);
        drop(again);
        assert!(library.loans.open().is_empty());
    }

    #[test]
    fn reading_and_verifying_do_not_wait_for_a_save_that_is_being_committed() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let saved = library.capture(capture("work")).unwrap();
        // 保存の確定の途中を模す。書き込み用の接続を持ったまま、未確定の変更を置く。
        let writer = library.conn.lock().unwrap();
        writer
            .execute_batch("BEGIN IMMEDIATE; UPDATE library_meta SET generation=generation+100")
            .unwrap();
        // 接続が一本だった頃は、ここで永久に待った。今は確定済みの状態を読んで返る。
        assert_eq!(
            library.current_snapshot(saved.entity_id).unwrap(),
            saved.snapshot_id
        );
        assert_eq!(library.snapshots(saved.entity_id).unwrap().len(), 1);
        assert_eq!(library.works(10).unwrap().len(), 1);
        let files = library.verify().unwrap();
        assert!(files > 0);
        // 借りた接続は書き込めない。
        assert!(library
            .reader()
            .unwrap()
            .execute("UPDATE library_meta SET generation=0", [])
            .is_err());
        writer.execute_batch("ROLLBACK").unwrap();
        drop(writer);
        // 確定した保存は、次に借りた接続から見える。
        let mut another = capture("another work");
        another.external_key = "456".into();
        library.capture(another).unwrap();
        assert_eq!(library.works(10).unwrap().len(), 2);
        assert!(library.verify().unwrap() > files);
    }

    #[test]
    fn profile_preview_urls_and_object_key_order_do_not_change_source_content() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let profile = |items: Value| {
            let mut input = capture("profile");
            input.kind = EntityKind::Person;
            input.body = None;
            input.metadata.insert("profile_items".into(), items);
            input
        };
        let first=library.capture(profile(serde_json::from_str(r#"[{"id":"one","type":"image","imageUrl":"https://example.test/original","thumbnailUrl":"https://example.test/small"}]"#).unwrap())).unwrap();
        let next=library.capture(profile(serde_json::from_str(r#"[{"imageUrl":"https://example.test/original","id":"one","thumbnailUrl":"https://example.test/large","type":"image"}]"#).unwrap())).unwrap();
        assert!(!next.created_revision);
        let conn = library.conn.lock().unwrap();
        let hash = |id: LibraryId| {
            conn.query_row(
                "SELECT semantic_hash FROM revision_snapshots WHERE id=?1",
                [id.as_bytes().as_slice()],
                |r| r.get::<_, Vec<u8>>(0),
            )
            .unwrap()
        };
        assert_eq!(hash(first.snapshot_id), hash(next.snapshot_id));
        drop(conn);
        library.verify().unwrap();
    }

    #[test]
    fn structured_body_order_changes_are_revisions_and_preview_changes_only_add_a_snapshot() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let original = json!({"blocks":[{"type":"p","text":"one"},{"type":"image","imageId":"picture"},{"type":"p","text":"two"}],"imageMap":{"picture":{"originalUrl":"https://example.test/original.png","thumbnailUrl":"https://example.test/small.png"}}});
        let article = |data: Value| {
            let mut input = capture("article");
            input.provider = "fanbox".into();
            input.body = Some(SourceBody::FanboxBody(data));
            input
        };
        let first = library.capture(article(original.clone())).unwrap();
        let mut preview = original.clone();
        preview["imageMap"]["picture"]["thumbnailUrl"] = json!("https://example.test/large.png");
        let repaired = library.capture(article(preview.clone())).unwrap();
        assert!(!repaired.created_revision);
        let mut reordered = preview.clone();
        reordered["blocks"].as_array_mut().unwrap().swap(1, 2);
        let revised = library.capture(article(reordered.clone())).unwrap();
        assert!(revised.created_revision);
        let snapshots = library.snapshots(first.entity_id).unwrap();
        assert_eq!(
            snapshots.iter().map(|s| s.revision).collect::<Vec<_>>(),
            vec![1, 1, 2]
        );
        for (snapshot, expected) in [
            (first.snapshot_id, original),
            (repaired.snapshot_id, preview),
            (revised.snapshot_id, reordered),
        ] {
            let source = library
                .source_body(first.entity_id, snapshot)
                .unwrap()
                .unwrap();
            let SourceBody::FanboxBody(actual) = source else {
                panic!("本文形式が変わりました")
            };
            assert_eq!(actual, expected);
        }
        assert_eq!(snapshots[0].body_format, Some(BodyFormat::FanboxBody));
        assert_ne!(snapshots[0].body_file, snapshots[1].body_file);
        library.verify().unwrap();
    }

    #[test]
    fn incomplete_body_inputs_are_preserved_as_observations_and_do_not_replace_known_body() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let partial = |text: &str| {
            let mut input = capture("title");
            input.body = Some(text.into());
            input
                .field_states
                .insert("body".into(), "restricted".into());
            input
        };
        let first = library.capture(partial("partial input")).unwrap();
        assert!(library
            .source_body(first.entity_id, first.snapshot_id)
            .unwrap()
            .is_none());
        let mut full = capture("title");
        full.body = Some("full body".into());
        let full = library.capture(full).unwrap();
        assert!(!full.created_revision);
        let ignored = library.capture(partial("different partial input")).unwrap();
        assert!(!ignored.created_revision);
        assert_eq!(
            library
                .source_body(first.entity_id, ignored.snapshot_id)
                .unwrap()
                .unwrap()
                .text_content(),
            "full body"
        );
        assert_eq!(
            library
                .snapshots(first.entity_id)
                .unwrap()
                .last()
                .unwrap()
                .field_states["body"],
            "known"
        );
        let mut missing = partial("partial of changed work");
        missing
            .metadata
            .insert("title".into(), json!("changed title"));
        assert!(library.capture(missing).is_err());
        assert_eq!(
            library.current_snapshot(first.entity_id).unwrap(),
            ignored.snapshot_id
        );
        let conn = library.conn.lock().unwrap();
        let file: Vec<u8> = conn
            .query_row(
                "SELECT body_file_id FROM acquisition_observations WHERE result_snapshot_id=?1",
                [first.snapshot_id.as_bytes().as_slice()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(file, Fingerprint::of(b"partial input").0);
        drop(conn);
        library.verify().unwrap();
    }

    #[test]
    fn equivalent_publication_date_formats_share_a_revision_and_keep_each_raw_response() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let milliseconds = 1735754645123_i64;
        for (n, date) in [
            json!("2025-01-02T03:04:05.123+09:00"),
            json!("2025-01-01T18:04:05.123Z"),
            json!(milliseconds),
        ]
        .into_iter()
        .enumerate()
        {
            let raw = serde_json::to_vec(&json!({"create_date":date})).unwrap();
            let mut input = capture("title");
            input.metadata.insert("create_date".into(), date);
            input.raw = raw.clone().into();
            let saved = library.capture(input).unwrap();
            assert_eq!(saved.created_revision, n == 0);
            assert_eq!(
                library.works(1).unwrap()[0].published_at,
                Some(milliseconds)
            );
            let mut restored = Vec::new();
            library
                .objects
                .export(&library.file(Fingerprint::of(&raw)).unwrap(), &mut restored)
                .unwrap();
            assert_eq!(restored, raw);
            let snapshots = library.snapshots(saved.entity_id).unwrap();
            assert_eq!(snapshots.len(), n + 1);
            assert!(snapshots
                .iter()
                .all(|s| s.revision_id == snapshots[0].revision_id
                    && s.metadata["create_date"] == json!(milliseconds)));
        }
        library.verify().unwrap();
    }

    #[test]
    fn acquisition_time_is_preserved_without_using_the_clock_to_order_or_select_history() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let mut first = capture("title");
        first.acquired_at = Some(20);
        let request = first.request_id;
        let first = library.capture(first).unwrap();
        let mut next = capture("title");
        next.acquired_at = Some(10);
        let next = library.capture(next).unwrap();
        assert!(!next.created_revision);
        let snapshots = library.snapshots(first.entity_id).unwrap();
        assert_eq!(
            snapshots
                .iter()
                .map(|s| (s.sequence, s.saved_at))
                .collect::<Vec<_>>(),
            vec![(1, 20), (2, 10)]
        );
        assert_eq!(
            library.current_snapshot(first.entity_id).unwrap(),
            next.snapshot_id
        );
        let mut retry = capture("title");
        retry.acquired_at = Some(20);
        retry.request_id = request;
        assert_eq!(
            library.capture(retry).unwrap().snapshot_id,
            first.snapshot_id
        );
        assert_eq!(
            library.current_snapshot(first.entity_id).unwrap(),
            next.snapshot_id
        );
        let mut changed = capture("title");
        changed.acquired_at = Some(21);
        changed.request_id = request;
        assert!(library.capture(changed).is_err());
        let mut invalid = capture("title");
        invalid.acquired_at = Some(i64::MAX);
        assert!(library.capture(invalid).is_err());
        let conn = library.conn.lock().unwrap();
        let (acquired, recorded): (i64, i64) = conn
            .query_row(
                "SELECT acquired_at,recorded_at FROM acquisition_observations WHERE request_id=?1",
                [request.as_bytes().as_slice()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(acquired, 20);
        assert!(recorded > acquired);
        assert_eq!(
            conn.query_row("SELECT added_at FROM library_items", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            20
        );
        drop(conn);
        library.verify().unwrap();
    }

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("piep-library-{}", LibraryId::now_v7())))
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn capture(title: &str) -> Capture {
        Capture {
            acquired_at: None,
            request_id: LibraryId::now_v7(),
            provider: "pixiv".into(),
            external_key: "123".into(),
            kind: EntityKind::Work,
            route: "test".into(),
            raw: b"{ \"text\": \"original\" }\r\n".to_vec().into(),
            metadata: BTreeMap::from([
                ("title".into(), json!(title)),
                ("author_name".into(), json!("作者")),
            ]),
            field_states: BTreeMap::from([("caption".into(), "unknown".into())]),
            body: Some("本文\n\n原本".into()),
            media: vec![],
            attachments: vec![],
        }
    }

    fn image(quality: &str, bytes: &[u8]) -> CapturedMedia {
        CapturedMedia {
            slot: "cover".into(),
            role: "cover".into(),
            source_key: Some("same-source-image".into()),
            source_url: Some(format!("https://example.invalid/{quality}")),
            quality: quality.into(),
            original_name: format!("{quality}.png"),
            mime_type: "image/png".into(),
            bytes: Some(bytes.to_vec().into()),
        }
    }

    #[test]
    fn renditions_are_reused_and_runtime_capture_never_downgrades_a_known_original() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let input = |quality, bytes: &[u8]| {
            let mut c = capture("title");
            c.media.push(image(quality, bytes));
            c
        };
        let first = library.capture(input("original", b"original")).unwrap();
        let second = library.capture(input("original", b"original")).unwrap();
        assert!(!second.created_revision);
        {
            let conn = library.conn.lock().unwrap();
            assert_eq!(
                conn.query_row("SELECT count(*) FROM media_renditions", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
            assert_eq!(
                conn.query_row("SELECT count(*) FROM media_observations", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                2
            );
        }
        let current = library.capture(input("thumbnail", b"thumbnail")).unwrap();
        assert!(!current.created_revision);
        assert_eq!(
            library
                .media_file(first.entity_id, current.snapshot_id, "cover")
                .unwrap()
                .id,
            Fingerprint::of(b"original")
        );
        {
            let conn = library.conn.lock().unwrap();
            let name: String = conn
                .query_row(
                    "SELECT original_name FROM snapshot_media WHERE snapshot_id=?1",
                    [current.snapshot_id.as_bytes().as_slice()],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(name, "original.png");
        }
        let mut changed = input("thumbnail", b"different picture");
        changed.media[0].source_key = Some("different-source-image".into());
        let changed = library.capture(changed).unwrap();
        assert!(changed.created_revision);
        assert_eq!(
            library
                .media_file(first.entity_id, changed.snapshot_id, "cover")
                .unwrap()
                .id,
            Fingerprint::of(b"different picture")
        );
        library.verify().unwrap();
    }

    #[test]
    fn unknown_quality_is_not_assumed_to_be_a_thumbnail() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        for (quality, bytes) in [
            ("master", b"master".as_slice()),
            ("unknown", b"unknown".as_slice()),
            ("thumbnail", b"thumb".as_slice()),
        ] {
            let mut input = capture("title");
            input.media.push(image(quality, bytes));
            let saved = library.capture(input).unwrap();
            let expected = if quality == "thumbnail" {
                b"master".as_slice()
            } else {
                bytes
            };
            assert_eq!(
                library
                    .media_file(saved.entity_id, saved.snapshot_id, "cover")
                    .unwrap()
                    .id,
                Fingerprint::of(expected)
            );
        }
        library.verify().unwrap();
    }

    #[test]
    fn supplementary_images_and_metadata_do_not_create_author_revisions() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let mut initial = capture("題名");
        initial.media.push(image("thumbnail", b"thumbnail bytes"));
        let first = library.capture(initial).unwrap();
        assert!(first.created_revision);
        let mut next = capture("題名");
        next.media
            .push(image("original", b"original bytes with ICC and EXIF"));
        next.metadata
            .insert("caption".into(), json!("補完した説明"));
        next.field_states.insert("caption".into(), "known".into());
        let supplemented = library.capture(next).unwrap();
        assert_eq!(first.entity_id, supplemented.entity_id);
        assert_ne!(first.snapshot_id, supplemented.snapshot_id);
        assert!(!supplemented.created_revision);
        {
            let conn = library.conn.lock().unwrap();
            assert_eq!(
                conn.query_row("SELECT count(*) FROM source_revisions", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
            let hashes:Vec<Vec<u8>>=conn.prepare("SELECT f.id FROM snapshot_media s JOIN media_renditions r ON r.id=s.rendition_id JOIN content_files f ON f.id=r.file_id ORDER BY s.snapshot_id").unwrap().query_map([],|r|r.get(0)).unwrap().collect::<std::result::Result<_,_>>().unwrap();
            assert_eq!(hashes.len(), 2);
            assert_ne!(hashes[0], hashes[1]);
        }
        let edit = library.capture(capture("変更した題名")).unwrap();
        assert!(edit.created_revision);
        let reverted = library.capture(capture("題名")).unwrap();
        assert!(reverted.created_revision);
        assert_eq!(
            library
                .conn
                .lock()
                .unwrap()
                .query_row("SELECT count(*) FROM source_revisions", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            3
        );
        assert_eq!(library.works(10).unwrap()[0].title, "題名");
        library.verify().unwrap();
        assert!(matches!(Library::open(&temp.0), Err(Error::Busy)));
        drop(library);
        Library::open(&temp.0).unwrap().verify().unwrap();
    }

    #[test]
    fn retried_requests_are_idempotent_and_conflicting_retries_are_rejected() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let request = LibraryId::now_v7();
        let mut first = capture("同じ要求");
        first.request_id = request;
        let result = library.capture(first).unwrap();
        let mut retry = capture("同じ要求");
        retry.request_id = request;
        assert_eq!(
            library.capture(retry).unwrap().snapshot_id,
            result.snapshot_id
        );
        let mut conflicting = capture("別の内容");
        conflicting.request_id = request;
        assert!(library.capture(conflicting).is_err());
        let conn = library.conn.lock().unwrap();
        assert_eq!(
            conn.query_row("SELECT count(*) FROM revision_snapshots", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM outbox", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn a_failed_capture_rolls_back_its_catalogue_and_does_not_overwrite_a_snapshot() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let first = library.capture(capture("元の題名")).unwrap();
        let mut invalid = capture("失敗した変更");
        invalid.media.push(image("invalid-quality", b"invalid"));
        assert!(library.capture(invalid).is_err());
        assert_eq!(library.works(10).unwrap()[0].snapshot_id, first.snapshot_id);
        let conn = library.conn.lock().unwrap();
        assert_eq!(
            conn.query_row("SELECT count(*) FROM source_revisions", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert!(conn
            .execute(
                "UPDATE revision_snapshots SET metadata_json='{}' WHERE id=?1",
                [first.snapshot_id.as_bytes().as_slice()]
            )
            .is_err());
        let foreign = LibraryId::now_v7();
        conn.execute(
            "INSERT INTO entities VALUES(?1,'work',0,NULL)",
            [foreign.as_bytes().as_slice()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO works(id,content_type) VALUES(?1,'novel')",
            [foreign.as_bytes().as_slice()],
        )
        .unwrap();
        assert!(conn
            .execute(
                "INSERT INTO entity_current(entity_id,snapshot_id,generation) VALUES(?1,?2,1)",
                params![
                    foreign.as_bytes().as_slice(),
                    first.snapshot_id.as_bytes().as_slice()
                ]
            )
            .is_err());
        assert!(conn
            .execute(
                "INSERT INTO edit_revisions(id,work_id,base_snapshot_id,content_file_id,created_at) VALUES(?1,?2,?3,?4,0)",
                params![
                    LibraryId::now_v7().as_bytes().as_slice(),
                    foreign.as_bytes().as_slice(),
                    first.snapshot_id.as_bytes().as_slice(),
                    Fingerprint::of(b"missing").0.as_slice()
                ]
            )
            .is_err());
    }

    #[test]
    fn creation_restarts_after_the_database_is_committed_but_the_marker_is_not_published() {
        let temp = Temp::new();
        let id = {
            let library = Library::create(&temp.0).unwrap();
            library.id
        };
        fs::rename(temp.0.join("library.json"), temp.0.join(".creation.json")).unwrap();
        assert!(Library::open(&temp.0).is_err());
        let recovered = Library::create(&temp.0).unwrap();
        assert_eq!(recovered.id, id);
        recovered.verify().unwrap();
        drop(recovered);
        assert!(Library::create(&temp.0).is_err());
        assert_eq!(Library::open(&temp.0).unwrap().id, id);
    }

    #[test]
    fn author_display_names_and_tag_order_do_not_create_a_source_revision() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let mut first = capture("題名");
        first
            .metadata
            .insert("author_key".into(), serde_json::json!(123));
        first
            .metadata
            .insert("tags".into(), serde_json::json!(["乙", "甲"]));
        let initial = library.capture(first).unwrap();
        let mut next = capture("題名");
        next.metadata
            .insert("author_key".into(), serde_json::json!(123));
        next.metadata
            .insert("author_name".into(), serde_json::json!("新しい作者名"));
        next.metadata
            .insert("tags".into(), serde_json::json!(["甲", "乙", "甲"]));
        let saved = library.capture(next).unwrap();
        assert!(!saved.created_revision);
        let conn = library.conn.lock().unwrap();
        let first: Vec<u8> = conn
            .query_row(
                "SELECT semantic_hash FROM revision_snapshots WHERE id=?1",
                [initial.snapshot_id.as_bytes().as_slice()],
                |r| r.get(0),
            )
            .unwrap();
        let second: Vec<u8> = conn
            .query_row(
                "SELECT semantic_hash FROM revision_snapshots WHERE id=?1",
                [saved.snapshot_id.as_bytes().as_slice()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(first, second);
        assert!(conn
            .execute(
                "DELETE FROM snapshot_tags WHERE snapshot_id=?1",
                [saved.snapshot_id.as_bytes().as_slice()]
            )
            .is_err());
        assert!(conn
            .execute("UPDATE source_revisions SET ordinal=50", [])
            .is_err());
        assert_eq!(
            conn.query_row("SELECT count(*) FROM people", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn current_logical_size_counts_raw_attachments_and_media_once_per_file_without_the_derived_body(
    ) {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let mut input = capture("題名");
        input.raw = b"raw provenance".to_vec().into();
        input.body = Some("本文".into());
        input.media = vec![image("original", b"shared picture")];
        input.attachments = vec![
            CapturedAttachment {
                slot: "same".into(),
                original_name: "picture.png".into(),
                mime_type: None,
                bytes: b"shared picture".to_vec().into(),
            },
            CapturedAttachment {
                slot: "other".into(),
                original_name: "other.zip".into(),
                mime_type: None,
                bytes: b"attachment".to_vec().into(),
            },
        ];
        library.capture(input).unwrap();
        assert_eq!(
            library.works(1).unwrap()[0].logical_size,
            (b"raw provenance".len() + b"shared picture".len() + b"attachment".len()) as u64
        );
    }

    #[test]
    fn profile_identity_and_current_state_are_explicit_and_quality_is_not_a_revision() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let profile = |name: &str, quality: &str, bytes: &[u8]| Capture {
            acquired_at: None,
            request_id: LibraryId::now_v7(),
            provider: "local".into(),
            external_key: "author".into(),
            kind: EntityKind::Person,
            route: "test".into(),
            raw: b"{}".to_vec().into(),
            metadata: BTreeMap::from([("display_name".into(), json!(name))]),
            field_states: BTreeMap::from([("media".into(), "known".into())]),
            body: None,
            media: vec![CapturedMedia {
                slot: "icon".into(),
                role: "icon".into(),
                source_key: Some("same-author-picture".into()),
                source_url: None,
                quality: quality.into(),
                original_name: "icon.png".into(),
                mime_type: "image/png".into(),
                bytes: Some(bytes.to_vec().into()),
            }],
            attachments: vec![],
        };
        let first = library
            .capture(profile("Old name", "thumbnail", b"thumbnail"))
            .unwrap();
        let repaired = library
            .capture(profile("Old name", "original", b"original"))
            .unwrap();
        assert!(!repaired.created_revision);
        let renamed = library
            .capture(profile("New name", "original", b"original"))
            .unwrap();
        assert!(renamed.created_revision);
        assert_eq!(
            library.current_snapshot(first.entity_id).unwrap(),
            renamed.snapshot_id
        );
        let states = library.snapshots(first.entity_id).unwrap();
        assert_eq!(
            states.iter().map(|s| s.revision).collect::<Vec<_>>(),
            vec![1, 1, 2]
        );
        assert_eq!(
            library
                .media_file(first.entity_id, first.snapshot_id, "icon")
                .unwrap()
                .id,
            Fingerprint::of(b"thumbnail")
        );
        assert!(library.works(10).unwrap().is_empty());
        library.verify().unwrap();
    }

    #[test]
    fn known_media_can_be_missing_then_filled_without_changing_the_source_revision() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let mut first = capture("題名");
        let mut missing = image("unknown", b"unused");
        missing.bytes = None;
        first.media.push(missing);
        first.field_states.insert("media".into(), "known".into());
        let initial = library.capture(first).unwrap();
        assert!(library
            .media_file(initial.entity_id, initial.snapshot_id, "cover")
            .is_err());
        let mut repaired = capture("題名");
        repaired.media.push(image("original", b"repaired"));
        repaired.field_states.insert("media".into(), "known".into());
        let repaired = library.capture(repaired).unwrap();
        assert!(!repaired.created_revision);
        assert!(library
            .media_file(initial.entity_id, initial.snapshot_id, "cover")
            .is_err());
        library
            .media_file(repaired.entity_id, repaired.snapshot_id, "cover")
            .unwrap();
    }

    #[test]
    fn attachment_replacement_is_a_revision_and_a_complete_empty_list_removes_current_references() {
        let temp = Temp::new();
        let library = Library::create(&temp.0).unwrap();
        let attachment = |bytes: &[u8]| CapturedAttachment {
            slot: "file:one".into(),
            original_name: "one.pdf".into(),
            mime_type: Some("application/pdf".into()),
            bytes: bytes.to_vec().into(),
        };
        let mut first = capture("題名");
        first.attachments.push(attachment(b"original document"));
        first
            .field_states
            .insert("attachments".into(), "known".into());
        let first = library.capture(first).unwrap();
        let mut second = capture("題名");
        second.attachments.push(attachment(b"changed document"));
        second
            .field_states
            .insert("attachments".into(), "known".into());
        assert!(library.capture(second).unwrap().created_revision);
        let mut third = capture("題名");
        third
            .field_states
            .insert("attachments".into(), "known".into());
        let third = library.capture(third).unwrap();
        assert!(third.created_revision);
        let conn = library.conn.lock().unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT count(*) FROM snapshot_files WHERE snapshot_id=?1",
                [first.snapshot_id.as_bytes().as_slice()],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row(
                "SELECT count(*) FROM snapshot_files WHERE snapshot_id=?1",
                [third.snapshot_id.as_bytes().as_slice()],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
    }
}
