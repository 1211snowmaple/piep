use super::*;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use std::sync::atomic::AtomicUsize;

const NO_WAIT: &[Duration] = &[Duration::ZERO, Duration::ZERO];

/// 届いた要求（方式、パスと問い合わせ、見出し、本文）を覚える送り先。はじめの `refuse` 回は断る。
struct Receiver {
    address: String,
    received: mpsc::UnboundedReceiver<Received>,
    attempts: Arc<AtomicUsize>,
}

#[derive(Debug)]
struct Received {
    method: String,
    url: Url,
    headers: axum::http::HeaderMap,
    body: String,
}

struct Sink {
    sender: mpsc::UnboundedSender<Received>,
    attempts: Arc<AtomicUsize>,
    refuse: usize,
}

async fn receive(State(sink): State<Arc<Sink>>, request: Request) -> Response {
    if sink.attempts.fetch_add(1, Ordering::SeqCst) < sink.refuse {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let (parts, body) = request.into_parts();
    let body = axum::body::to_bytes(body, 65536).await.unwrap();
    let _ = sink.sender.send(Received {
        method: parts.method.to_string(),
        url: Url::parse("http://receiver")
            .unwrap()
            .join(&parts.uri.to_string())
            .unwrap(),
        headers: parts.headers,
        body: String::from_utf8(body.to_vec()).unwrap(),
    });
    StatusCode::OK.into_response()
}

impl Receiver {
    async fn start(refuse: usize) -> Self {
        let (sender, received) = mpsc::unbounded_channel();
        let attempts = Arc::new(AtomicUsize::new(0));
        let sink = Arc::new(Sink {
            sender,
            attempts: Arc::clone(&attempts),
            refuse,
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let router = axum::Router::new().fallback(receive).with_state(sink);
        tokio::spawn(async move { axum::serve(listener, router).await });
        Self {
            address,
            received,
            attempts,
        }
    }

    async fn next(&mut self) -> Received {
        tokio::time::timeout(Duration::from_secs(20), self.received.recv())
            .await
            .unwrap()
            .unwrap()
    }
}

fn config(text: &str) -> Vec<NotifyConfig> {
    #[derive(Deserialize)]
    struct File {
        notify: Vec<NotifyConfig>,
    }
    toml::from_str::<File>(text).unwrap().notify
}

fn notifier(text: &str) -> Arc<Notifier> {
    Notifier::start_with(&config(text), None, Box::new(|| "書斎".into()), NO_WAIT).unwrap()
}

fn query(url: &Url, name: &str) -> Vec<String> {
    url.query_pairs()
        .filter(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
        .collect()
}

#[tokio::test]
async fn problems_reach_every_target_and_successes_only_those_that_asked() {
    let (mut all, mut ntfy) = (Receiver::start(0).await, Receiver::start(0).await);
    let notifier = notifier(&format!(
        "[[notify]]\nkind = \"json\"\nurl = \"{}/hook\"\nevents = [\"backup_finished\", \"backup_failed\"]\n
         [[notify]]\nkind = \"ntfy\"\nurl = \"{}/topic\"",
        all.address, ntfy.address
    ));
    notifier.tell(Event::BackupFinished, "3 秒で作りました");
    notifier.tell(Event::BackupFailed, "写しを作れませんでした");
    let body: serde_json::Value = serde_json::from_str(&all.next().await.body).unwrap();
    assert_eq!(body["event"], "backup_finished");
    assert_eq!(body["server"], "書斎");
    assert_eq!(body["message"], "3 秒で作りました");
    assert!(body["at"].is_string() && body["title"].is_string());
    let body: serde_json::Value = serde_json::from_str(&all.next().await.body).unwrap();
    assert_eq!(body["event"], "backup_failed");

    // 何も選んでいなければ問題だけ。
    let received = ntfy.next().await;
    assert_eq!(
        (received.method.as_str(), received.url.path()),
        ("POST", "/topic")
    );
    assert_eq!(received.body, "写しを作れませんでした");
    assert_eq!(received.headers["priority"], "high");
    let title = received.headers["title"].to_str().unwrap();
    let title = title
        .strip_prefix("=?UTF-8?B?")
        .and_then(|title| title.strip_suffix("?="))
        .unwrap();
    let title = base64::engine::general_purpose::STANDARD
        .decode(title)
        .unwrap();
    assert_eq!(
        String::from_utf8(title).unwrap(),
        "書斎: バックアップに失敗しました"
    );
    assert_eq!(ntfy.attempts.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_push_monitor_hears_the_beat_and_stays_down_until_the_trouble_ends() {
    let mut monitor = Receiver::start(0).await;
    let targets = config(&format!(
        "[[notify]]\nkind = \"uptime-kuma\"\nurl = \"{}/api/push/key?status=up&msg=OK&ping=\"",
        monitor.address
    ));
    let mut target = Target::new(&targets[0]).unwrap();
    target.kind = Kind::UptimeKuma(Duration::from_millis(50));
    let troubles = Arc::new(Mutex::new(Troubles::new()));
    let (sender, messages) = mpsc::channel(WAITING);
    let target = Arc::new(target);
    tokio::spawn(work(
        Arc::clone(&target),
        client().unwrap(),
        messages,
        Arc::clone(&troubles),
        NO_WAIT,
    ));
    let notifier = Notifier {
        apps: None,
        targets: RwLock::new(vec![(target, sender)]),
        client: client().unwrap(),
        waits: NO_WAIT,
        troubles,
        server: Box::new(String::new),
        editing: Mutex::new(()),
    };
    let first = monitor.next().await;
    assert_eq!(
        (first.method.as_str(), first.url.path()),
        ("GET", "/api/push/key")
    );
    assert_eq!(query(&first.url, "status"), ["up"]);
    assert_eq!(query(&first.url, "msg"), ["OK"]);

    notifier.tell(Event::BackupFailed, "容量が足りません");
    while query(&monitor.next().await.url, "status") != ["down"] {}
    // 次の拍でも、直るまでは正常と伝えない。
    let beat = monitor.next().await;
    assert_eq!(query(&beat.url, "status"), ["down"]);
    assert_eq!(query(&beat.url, "msg"), ["容量が足りません"]);
    notifier.tell(Event::BackupFinished, "1 秒で作りました");
    while query(&monitor.next().await.url, "status") != ["up"] {}
}

#[tokio::test]
async fn delivery_is_retried_and_a_lost_notice_shows_only_the_host() {
    let mut late = Receiver::start(2).await;
    let lost = Receiver::start(usize::MAX).await;
    let notifier = notifier(&format!(
        "[[notify]]\nkind = \"json\"\nurl = \"{}/secret-key\"\n
         [[notify]]\nkind = \"json\"\nurl = \"{}/secret-key\"",
        late.address, lost.address
    ));
    notifier.tell(Event::SyncFailed, "棚を組めませんでした");
    late.next().await;
    assert_eq!(late.attempts.load(Ordering::SeqCst), 3);
    tokio::time::timeout(Duration::from_secs(20), async {
        while lost.attempts.load(Ordering::SeqCst) < 3 || notifier.status()[0].failed {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        while !notifier.status()[1].failed {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let status = serde_json::to_string(&notifier.status()).unwrap();
    assert_eq!(
        status,
        r#"[{"host":"127.0.0.1","failed":false},{"host":"127.0.0.1","failed":true}]"#
    );
}

#[tokio::test]
async fn the_same_trouble_is_told_again_only_after_a_while() {
    let notifier = notifier("notify = []");
    let start = Instant::now();
    let note = |event, text, after: u64| {
        notifier.note(event, text, start + Duration::from_secs(after * 3600))
    };
    assert!(note(Event::BackupFailed, "容量", 0));
    assert!(!note(Event::BackupFailed, "容量", 1));
    // 理由が変われば知らせる。
    assert!(note(Event::BackupFailed, "コマンド", 2));
    assert!(!note(Event::BackupFailed, "コマンド", 3));
    assert!(note(Event::BackupFailed, "コマンド", 23));
    // 一度直ったら、次の失敗はすぐ知らせる。
    assert!(note(Event::BackupFinished, "", 24));
    assert!(note(Event::BackupFailed, "コマンド", 24));
}

#[tokio::test]
async fn low_space_ends_only_after_it_grows_past_the_line() {
    let mut receiver = Receiver::start(0).await;
    let notifier = notifier(&format!(
        "[[notify]]\nkind = \"json\"\nurl = \"{}\"",
        receiver.address
    ));
    let gb = 1_000_000_000;
    for free in [20 * gb, 9 * gb, 10 * gb, 9 * gb, 11 * gb, 9 * gb] {
        notifier.note_space(free, 10);
    }
    receiver.next().await;
    receiver.next().await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(receiver.attempts.load(Ordering::SeqCst), 2);
}

#[test]
fn a_wrong_target_is_refused_without_showing_its_url() {
    for (text, part) in [
        ("kind = \"json\"\nurl = \"ftp://example.com/secret-key\"", "notify.url"),
        ("kind = \"json\"\nurl = \"secret-key\"", "notify.url"),
        (
            "kind = \"uptime-kuma\"\nurl = \"https://example.com/secret-key\"\nheartbeat_minutes = 0",
            "heartbeat_minutes",
        ),
    ] {
        let targets = config(&format!("[[notify]]\n{text}"));
        assert!(!format!("{targets:?}").contains("secret-key"));
        let error = validate(&targets).unwrap_err();
        assert!(error.contains(part) && !error.contains("secret-key"), "{error}");
    }
}

#[tokio::test]
async fn phones_see_reading_events_while_server_care_stays_with_the_admin() {
    let mut hook = Receiver::start(0).await;
    let root = tempfile::tempdir().unwrap();
    let store = Arc::new(super::super::ServerStore::open(&root.path().join("state.db")).unwrap());
    store.allow_saves("saver", true).unwrap();
    let library = crate::library::protocol::Id::new(uuid::Uuid::now_v7()).unwrap();
    let inbox = Arc::new(NoticeInbox::new(store, library));
    let targets = config(&format!(
        "[[notify]]\nkind = \"json\"\nurl = \"{}\"\nevents = [\"works_saved\"]",
        hook.address
    ));
    let phones = Some(Arc::clone(&inbox));
    let notifier = Notifier::start_with(&targets, phones, Box::new(String::new), NO_WAIT).unwrap();
    for event in [
        Event::DiskLow,
        Event::BackupFailed,
        Event::SyncFailed,
        Event::SelfUpdateFailed,
        Event::ServerStarted,
    ] {
        notifier.tell(event, "管理者あて");
    }
    let detail = Detail {
        text: Some("『題』".into()),
        ..Detail::default()
    };
    notifier.tell_with(Event::WorksSaved, "1 作品", detail);
    notifier.tell(Event::AuthExpired, "接続し直してください");
    // 同じ問題を続けて知らせないのは、携帯でも同じ。
    notifier.tell(Event::AuthExpired, "接続し直してください");
    let seen = |device: &str| {
        let items = inbox.list(Some(device), Some(0)).unwrap().items;
        items
            .into_iter()
            .map(|item| (item.topic, item.text))
            .collect::<Vec<_>>()
    };
    let works = ("works".to_owned(), "『題』".to_owned());
    let checks = ("checks".to_owned(), "接続し直してください".to_owned());
    assert_eq!(seen("reader"), std::slice::from_ref(&works));
    assert_eq!(seen("saver"), [works, checks]);
    // 管理者（デスクトップ版）には、サーバーの問題も見せる。無事に始まったことは知らせない。
    let admin = inbox.list(None, Some(0)).unwrap().items;
    let topics: Vec<_> = admin.iter().map(|item| item.topic.as_str()).collect();
    assert_eq!(
        topics,
        ["server", "server", "server", "server", "works", "checks"]
    );
    // 作品の題は、外の送り先に渡さない。
    let body: serde_json::Value = serde_json::from_str(&hook.next().await.body).unwrap();
    assert_eq!(body["message"], "1 作品");
    assert!(!body.to_string().contains("『題』"));
}

#[tokio::test]
async fn targets_change_from_the_screen_without_a_restart_or_losing_the_rest_of_the_file() {
    let (mut first, mut second) = (Receiver::start(0).await, Receiver::start(0).await);
    let root = tempfile::tempdir().unwrap();
    let paths = ServerPaths::new(root.path()).unwrap();
    let text = format!(
        "listen = \"127.0.0.1:38777\" # 読み手\ndisk_low_gb = 20\n\n# 一つ目\n[[notify]]\nkind = \"json\"\nurl = \"{}/secret\"\n",
        first.address
    );
    std::fs::write(paths.config(), &text).unwrap();
    let notifier = notifier(&text.replace(
        "listen = \"127.0.0.1:38777\" # 読み手\ndisk_low_gb = 20\n",
        "",
    ));
    let change = |value: serde_json::Value| serde_json::from_value::<NotifyChange>(value).unwrap();
    let url = format!("{}/topic", second.address);
    let added =
        change(serde_json::json!({ "kind": "ntfy", "url": url, "events": ["backup_finished"] }));
    assert_eq!(
        notifier
            .edit(&paths, None, Some(&added))
            .unwrap()
            .as_deref(),
        Some("127.0.0.1")
    );
    assert!(notifier.edit(&paths, None, Some(&added)).is_err());
    let listed = notifier.list();
    assert!(!serde_json::to_string(&listed).unwrap().contains("secret"));
    assert_eq!((listed.len(), listed[1].kind), (2, "ntfy"));
    notifier.tell(Event::BackupFinished, "終わりました");
    assert_eq!(second.next().await.body, "終わりました");
    notifier.test(listed[1].id).await.unwrap().unwrap();
    assert!(second.next().await.body.contains("試し"));

    // URL を送らずに、知らせる出来事だけを変える。変えなかった送り先の番号は変わらない。
    let only = change(serde_json::json!({ "kind": "ntfy", "events": null }));
    notifier
        .edit(&paths, Some(listed[1].id), Some(&only))
        .unwrap();
    let now = notifier.list();
    assert_eq!((now[0].id, &now[1].events), (listed[0].id, &None));
    let written = std::fs::read_to_string(paths.config()).unwrap();
    assert!(written.contains("# 読み手") && written.contains("# 一つ目"));
    assert!(written.contains(&url) && written.contains("disk_low_gb = 20"));

    notifier.edit(&paths, Some(now[1].id), None).unwrap();
    assert_eq!(notifier.edit(&paths, Some(now[1].id), None).unwrap(), None);
    notifier.tell(Event::BackupFailed, "失敗しました");
    assert!(first.next().await.body.contains("失敗しました"));
    assert_eq!(second.attempts.load(Ordering::SeqCst), 2);
    assert!(!std::fs::read_to_string(paths.config())
        .unwrap()
        .contains("ntfy"));
}

#[test]
fn a_bad_target_from_the_screen_is_refused_without_repeating_the_url() {
    for value in [
        serde_json::json!({ "kind": "mail", "url": "https://a.example/secret" }),
        serde_json::json!({ "kind": "json", "url": "ftp://a.example/secret" }),
        serde_json::json!({ "kind": "json", "url": "https://a.example/secret", "events": [] }),
        serde_json::json!({ "kind": "uptime-kuma", "url": "https://a.example/secret", "heartbeatMinutes": 0 }),
    ] {
        let change: NotifyChange = serde_json::from_value(value).unwrap();
        assert!(!change.check().unwrap_err().contains("secret"));
        assert!(!format!("{change:?}").contains("secret"));
    }
    // 表の並びの代わりに、一行で書いた送り先も書き換えられる。
    let change = serde_json::json!({ "kind": "json", "url": "https://b.example/" });
    let change = serde_json::from_value(change).unwrap();
    let inline = "notify = [{ kind = \"ntfy\", url = \"https://a.example/x\" }]\n";
    let written = notify_text(inline, None, Some(&change)).unwrap().unwrap();
    assert_eq!(config(&written).len(), 2);
}
