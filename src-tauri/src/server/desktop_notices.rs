//! サーバーの知らせを、開いている間に受け取る。
//!
//! 携帯のアプリと同じ置き場を、管理者として読む。出し方（OS の通知か画面の中か）は受け取った側が決める。

use super::{admin_get_if_present, credential, DesktopServer};
use piep_mobile_api::{MobileNotice, MobileNotices};
use serde::{Deserialize, Serialize};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

/// サーバーへ聞きに行く間隔。
const POLL: Duration = Duration::from_secs(60);
/// 起動直後の読み込みと競わないように待つ。
const STARTUP_DELAY: Duration = Duration::from_secs(20);
/// 一度にこれより多ければ、一つにまとめる。
const SEPARATE: usize = 3;
/// まとめた知らせに並べる行。OS の通知に入る量に合わせる。
const LINES: usize = 3;

/// 一つの知らせとして出す物。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub title: String,
    pub text: String,
    pub target: NoticeTarget,
}

/// 押したときに開く画面。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeTarget {
    page: String,
    source: Option<String>,
    source_id: Option<String>,
}

pub type NoticeListener = Arc<dyn Fn(Vec<Notice>) + Send + Sync>;

/// `separate` 件までは一つずつ、越えたら一つにまとめる。
fn digest(mut items: Vec<MobileNotice>, separate: usize) -> Vec<Notice> {
    if items.len() <= separate {
        return items
            .into_iter()
            .map(|item| Notice {
                title: item.title,
                text: item.text,
                target: NoticeTarget {
                    page: item.page,
                    source: item.source,
                    source_id: item.source_id,
                },
            })
            .collect();
    }
    // 世話の要る知らせが混ざっていれば、それを先に並べて、そこから開く。
    items.sort_by_key(|item| (item.topic == "works", std::cmp::Reverse(item.id)));
    let page = if items[0].topic == "works" {
        "library"
    } else {
        "server"
    };
    let lines: Vec<_> = items
        .iter()
        .take(LINES)
        .map(|item| format!("{} {}", item.title, item.text))
        .collect();
    vec![Notice {
        title: format!("サーバーからの知らせ（{} 件）", items.len()),
        text: lines.join("\n"),
        target: NoticeTarget {
            page: page.into(),
            source: None,
            source_id: None,
        },
    }]
}

impl DesktopServer {
    /// 受け取った知らせを出す係を付ける。
    pub fn set_notice_listener(&self, listener: NoticeListener) {
        let _ = self.notice_listener.set(listener);
    }

    /// サーバーの知らせを受け取るかを切り替える。入れたときは、今より後の知らせから受け取る。
    pub fn set_notices(&self, enabled: bool) -> Result<(), String> {
        self.change_settings(|settings| {
            if settings.notices != enabled {
                settings.notices = enabled;
                settings.notices_cursor = None;
            }
        })
    }

    /// 一度聞いて、新しい知らせがあれば出す。
    pub async fn check_notices(&self) -> Result<(), String> {
        let _one = self.notices_lock.lock().await;
        let settings = self.settings();
        let Some(remote) = settings.remote.filter(|_| settings.notices) else {
            return Ok(());
        };
        let token = credential::load(&remote.url)?.ok_or("サーバーの鍵がありません")?;
        let after = settings.notices_cursor;
        let path = after.map_or_else(
            || "notices".to_owned(),
            |after| format!("notices?after={after}"),
        );
        let reply = admin_get_if_present(&self.clients, &remote, &token, &path).await?;
        // この口が無いか、まだ棚を配っていない。
        let Some(reply) = reply else {
            return Ok(());
        };
        let reply: MobileNotices =
            serde_json::from_value(reply).map_err(|_| "サーバーの返事を読めません".to_string())?;
        // 起動して初めての分は、閉じていた間のものなので一つにまとめる。
        let caught_up = self.notices_caught_up.swap(true, Ordering::Relaxed);
        if after == Some(reply.cursor) {
            return Ok(());
        }
        // 位置を先に進め、途中で終わっても同じ知らせを二度出さない。
        let mut current = false;
        self.change_settings(|settings| {
            // 聞いている間に切られたか、つなぎ直されたら、この返事は使わない。
            current = settings.notices
                && settings.remote.as_ref() == Some(&remote)
                && settings.notices_cursor == after;
            if current {
                settings.notices_cursor = Some(reply.cursor);
            }
        })?;
        let shown = digest(reply.items, if caught_up { SEPARATE } else { 1 });
        if current && !shown.is_empty() {
            if let Some(listener) = self.notice_listener.get() {
                listener(shown);
            }
        }
        Ok(())
    }

    /// 長い送信の間も届くよう、送信とは別に動かす。
    pub(super) fn start_notices(self: &Arc<Self>) {
        let server = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(STARTUP_DELAY).await;
            loop {
                if let Err(error) = server.check_notices().await {
                    log::debug!("サーバーの知らせを受け取れません: {error}");
                }
                tokio::time::sleep(POLL).await;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: i64, topic: &str, page: &str) -> MobileNotice {
        MobileNotice {
            id,
            topic: topic.into(),
            title: format!("題{id}"),
            text: format!("文{id}"),
            page: page.into(),
            source: None,
            source_id: None,
            at: id,
        }
    }

    #[test]
    fn a_few_notices_stay_separate_and_many_become_one() {
        let few = digest(
            vec![item(1, "works", "library"), item(2, "server", "server")],
            3,
        );
        assert_eq!(few.len(), 2);
        assert_eq!(few[1].target.page, "server");
        assert!(digest(vec![], 1).is_empty());

        // 直すことのある知らせを先に並べて、そこを開く。
        let mixed = vec![
            item(1, "server", "server"),
            item(2, "works", "library"),
            item(3, "works", "work"),
            item(4, "checks", "updates"),
        ];
        let one = digest(mixed, 3);
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].title, "サーバーからの知らせ（4 件）");
        assert_eq!(one[0].text, "題4 文4\n題1 文1\n題3 文3");
        assert_eq!(one[0].target.page, "server");
        let works = digest(vec![item(1, "works", "work"), item(2, "works", "work")], 1);
        assert_eq!(works[0].target.page, "library");
    }

    #[test]
    fn turning_it_on_starts_from_now() {
        let dir = tempfile::tempdir().unwrap();
        let server = DesktopServer::new(dir.path()).unwrap();
        assert!(!server.settings().notices);
        server.set_notices(true).unwrap();
        server
            .change_settings(|settings| settings.notices_cursor = Some(9))
            .unwrap();
        // 同じ値を選び直しても、受け取った位置は失わない。
        server.set_notices(true).unwrap();
        assert_eq!(server.settings().notices_cursor, Some(9));
        server.set_notices(false).unwrap();
        server.set_notices(true).unwrap();
        assert_eq!(server.settings().notices_cursor, None);
    }
}
