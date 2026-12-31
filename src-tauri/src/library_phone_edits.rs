//! 携帯が配信中の写しで頼んだ、更新の監視とコレクションの変更。
//!
//! 配信中の写しは送信のたびに入れ替わるので、変更そのものをサーバーの状態の DB に残し
//! （`server::phone_edits`）、入れ替えた写しとデスクトップ版の棚の両方へ、同じ決まりで当てる。
//! 要求 ID は棚の記録（outbox）に残る。送り手が取り込んだ変更は次の写しの記録にも載るので、
//! 何度当てても一度しか効かない。

use crate::library::{EntityKind, Error, Library, LibraryId, Result, UserStateChange, WatchEdit};
use crate::library_collection_edit::CollectionEdit;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// 作品は取得元の鍵で指す（サーバーで保存した作品は、二つの棚で棚の ID が違うことがある）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PhoneWork {
    pub provider: String,
    pub key: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PhoneEdit {
    WatchWork {
        work: PhoneWork,
        watching: bool,
    },
    /// `target` は `author` か `series`。`name` は、まだ見張っていない相手を加えるときの名前。
    WatchTarget {
        target: String,
        provider: String,
        key: String,
        name: String,
        watching: bool,
    },
    /// 新しいコレクションの ID は要求 ID（`phone_request`）と同じ。
    CreateCollection {
        title: String,
        works: Vec<PhoneWork>,
    },
    CollectionWorks {
        collection: LibraryId,
        add: Vec<PhoneWork>,
        remove: Vec<PhoneWork>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PhoneEditOutcome {
    Applied,
    /// もう当ててある。
    Known,
    /// この棚自身が後から同じものを変えたので、この棚の値を残した。
    Overruled,
    /// 相手の作品やコレクションが、この棚に無い。
    Missing,
}

impl PhoneEdit {
    /// 送り直された同じ頼みか。監視に添える名前は、頼まれたときの棚から引くので比べない。
    pub fn same_order(&self, other: &Self) -> bool {
        match (self, other) {
            (
                Self::WatchTarget {
                    target,
                    provider,
                    key,
                    watching,
                    ..
                },
                Self::WatchTarget {
                    target: other_target,
                    provider: other_provider,
                    key: other_key,
                    watching: other_watching,
                    ..
                },
            ) => {
                (target, provider, key, watching)
                    == (other_target, other_provider, other_key, other_watching)
            }
            _ => self == other,
        }
    }
}

/// 携帯の作った要求 ID から、棚に書く要求 ID を作る。版を 8 にして、この棚自身の変更と
/// 記録の上で見分ける（`adopted_request` と同じ）。同じ要求からはいつも同じ ID になる。
pub fn phone_request(request: LibraryId) -> LibraryId {
    let mut bytes = *request.as_bytes();
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    LibraryId::from_bytes(bytes)
}

impl Library {
    /// `request` は `phone_request` の ID。`since` は、この棚が前に送った（配る側では、前に受け取った）
    /// 記録の番号。それより後にこの棚自身が同じ監視を変えていれば、この棚の値を残す。`None` なら比べない。
    pub fn apply_phone_edit(
        &self,
        request: LibraryId,
        edit: &PhoneEdit,
        since: Option<i64>,
    ) -> Result<PhoneEditOutcome> {
        // 読んでから書くまでに別の操作が入ると世代の違いで断られるので、読み直してやり直す。
        for _ in 0..3 {
            if self.request_sequence(request)?.is_some() {
                return Ok(PhoneEditOutcome::Known);
            }
            let before = self.edit_generation()?;
            match self.try_phone_edit(request, edit, since) {
                Err(Error::Integrity(_) | Error::GenerationConflict { .. })
                    if self.edit_generation()? != before => {}
                Err(Error::ResourceUnavailable) => return Ok(PhoneEditOutcome::Missing),
                outcome => return outcome,
            }
        }
        Err(Error::Busy)
    }

    fn try_phone_edit(
        &self,
        request: LibraryId,
        edit: &PhoneEdit,
        since: Option<i64>,
    ) -> Result<PhoneEditOutcome> {
        match edit {
            PhoneEdit::WatchWork { work, watching } => {
                let Some(work) = self.phone_works(std::slice::from_ref(work))?.pop() else {
                    return Ok(PhoneEditOutcome::Missing);
                };
                if let Some(since) = since {
                    if self.work_watch_changed_here(work, since)? {
                        return Ok(PhoneEditOutcome::Overruled);
                    }
                }
                let state = self.user_state(work, self.id)?;
                self.set_user_state(
                    request,
                    work,
                    self.id,
                    state.generation,
                    UserStateChange {
                        favorite: None,
                        watching: Some(*watching),
                    },
                )?;
            }
            PhoneEdit::WatchTarget {
                target,
                provider,
                key,
                name,
                watching,
            } => {
                let generation = self.watch_generation()?;
                let known = self.watch_target_id(target, provider, key)?;
                if let (Some(known), Some(since)) = (known, since) {
                    if self.target_watch_changed_here(known, since)? {
                        return Ok(PhoneEditOutcome::Overruled);
                    }
                }
                let edit = match known {
                    Some(target) => WatchEdit::Enable {
                        target,
                        enabled: *watching,
                    },
                    None if !watching => return Ok(PhoneEditOutcome::Missing),
                    None => WatchEdit::Upsert {
                        target_type: target.clone(),
                        provider: provider.clone(),
                        key: key.clone(),
                        name: name.clone(),
                        enabled: true,
                        options: serde_json::json!({}),
                    },
                };
                self.edit_watch(request, generation, edit)?;
            }
            PhoneEdit::CreateCollection { title, works } => {
                self.edit_collection(
                    request,
                    request,
                    CollectionEdit::Create {
                        title: title.clone(),
                        description: None,
                        ordered: false,
                        works: self.phone_works(works)?,
                    },
                )?;
            }
            PhoneEdit::CollectionWorks {
                collection,
                add,
                remove,
            } => {
                self.edit_collection(
                    request,
                    *collection,
                    CollectionEdit::Change {
                        add: self.phone_works(add)?,
                        remove: self.phone_entities(remove)?,
                    },
                )?;
            }
        }
        Ok(PhoneEditOutcome::Applied)
    }

    /// 棚に載っている作品だけを、渡した順で引く。
    fn phone_works(&self, works: &[PhoneWork]) -> Result<Vec<LibraryId>> {
        let mut found = self.phone_entities(works)?;
        let mut missing = None;
        found.retain(|id| match self.library_item_generation(*id) {
            Ok(item) => item.is_some(),
            Err(error) => {
                missing = Some(error);
                false
            }
        });
        missing.map_or(Ok(found), Err)
    }

    /// 棚から外した作品も含めて、取得元の鍵で引く。
    fn phone_entities(&self, works: &[PhoneWork]) -> Result<Vec<LibraryId>> {
        works
            .iter()
            .filter_map(|work| self.work_by_key(&work.provider, &work.key).transpose())
            .collect()
    }

    /// 棚の ID で渡された作品の、取得元の鍵。棚に載っていないものは飛ばす。
    pub fn phone_work_keys(&self, works: &[LibraryId]) -> Result<Vec<PhoneWork>> {
        self.work_keys(
            works,
            "AND EXISTS(SELECT 1 FROM library_items WHERE work_id=i.entity_id)",
        )
    }

    /// 棚から外した作品も含めた、取得元の鍵。
    pub fn phone_member_keys(&self, works: &[LibraryId]) -> Result<Vec<PhoneWork>> {
        self.work_keys(works, "")
    }

    fn work_keys(&self, works: &[LibraryId], on_shelf: &str) -> Result<Vec<PhoneWork>> {
        let conn = self.reader()?;
        let mut statement = conn.prepare(&format!(
            "SELECT i.provider,i.external_key FROM external_identities i
             WHERE i.entity_id=?1 AND i.kind='work' {on_shelf}
             ORDER BY i.provider,i.external_key LIMIT 1",
        ))?;
        let mut keys = Vec::with_capacity(works.len());
        for work in works {
            keys.extend(
                statement
                    .query_row([work.as_bytes().as_slice()], |row| {
                        Ok(PhoneWork {
                            provider: row.get(0)?,
                            key: row.get(1)?,
                        })
                    })
                    .optional()?,
            );
        }
        Ok(keys)
    }

    /// 作者・シリーズを見張っているか。`target` は `author` か `series`。
    pub fn is_watching(&self, target: &str, provider: &str, key: &str) -> Result<bool> {
        Ok(self
            .reader()?
            .query_row(
                &format!("SELECT t.enabled {WATCH_TARGET}"),
                params![provider, watch_kind(target)?, key],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(false))
    }

    /// 見張っている作者かシリーズの、取得元と取得元の ID。
    pub fn watched_keys(&self, kind: EntityKind) -> Result<HashSet<(String, String)>> {
        let conn = self.reader()?;
        let mut statement = conn.prepare(
            "SELECT i.provider,i.external_key FROM watch_targets t
             JOIN external_identities i ON i.entity_id=t.entity_id
             WHERE i.kind=?1 AND t.enabled=1",
        )?;
        let rows = statement.query_map(
            [match kind {
                EntityKind::Person => "person",
                _ => "series",
            }],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    fn watch_target_id(
        &self,
        target: &str,
        provider: &str,
        key: &str,
    ) -> Result<Option<LibraryId>> {
        self.reader()?
            .query_row(
                &format!("SELECT t.id {WATCH_TARGET}"),
                params![provider, watch_kind(target)?, key],
                |row| row.get::<_, Vec<u8>>(0),
            )
            .optional()?
            .map(|bytes| {
                LibraryId::from_slice(&bytes)
                    .map_err(|_| Error::Integrity("監視の識別子が不正です".into()))
            })
            .transpose()
    }

    /// この要求の結果を載せた、棚の記録の番号。
    pub fn request_sequence(&self, request: LibraryId) -> Result<Option<i64>> {
        Ok(self
            .reader()?
            .query_row(
                "SELECT sequence FROM outbox WHERE request_id=?1",
                [request.as_bytes().as_slice()],
                |row| row.get(0),
            )
            .optional()?)
    }

    fn edit_generation(&self) -> Result<i64> {
        Ok(self.reader()?.query_row(
            "SELECT generation FROM library_meta WHERE singleton=1",
            [],
            |row| row.get(0),
        )?)
    }

    fn work_watch_changed_here(&self, work: LibraryId, since: i64) -> Result<bool> {
        Ok(self.reader()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM outbox WHERE entity_id=?1 AND operation='user_state'
               AND sequence>?2 AND substr(hex(request_id),13,1)<>'8'
               AND payload_json->>'$.request.watching' IS NOT NULL)",
            params![work.as_bytes().as_slice(), since],
            |row| row.get(0),
        )?)
    }

    fn target_watch_changed_here(&self, target: LibraryId, since: i64) -> Result<bool> {
        Ok(self.reader()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM outbox WHERE operation='watch'
               AND sequence>?2 AND substr(hex(request_id),13,1)<>'8'
               AND payload_json->>'$.result.id'=?1
               AND payload_json->>'$.request.edit.kind' IN ('upsert','enable'))",
            params![target.to_string(), since],
            |row| row.get(0),
        )?)
    }
}

const WATCH_TARGET: &str = "FROM watch_targets t
    JOIN external_identities i ON i.entity_id=t.entity_id
    WHERE i.provider=?1 AND i.kind=?2 AND i.external_key=?3";

fn watch_kind(target: &str) -> Result<&'static str> {
    match target {
        "author" => Ok("person"),
        "series" => Ok("series"),
        _ => Err(Error::Integrity(
            "監視は作者・シリーズを指定してください".into(),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::WorkSave;
    use crate::test_root::TestRoot;

    fn shelf() -> (TestRoot, Library, Vec<LibraryId>) {
        let temp = TestRoot::new("phone-edits");
        let library = Library::create(&temp.0).unwrap();
        let works = ["1", "2", "3"]
            .map(|key| {
                library
                    .save_readable_work(
                        WorkSave {
                            request: LibraryId::now_v7(),
                            provider: "pixiv",
                            key,
                            route: "test",
                            data: &serde_json::json!({
                                "detail": {"title": key, "user": {"id": "77", "name": "作者"}},
                                "text": "本文",
                            }),
                            assets: vec![],
                        },
                        None,
                    )
                    .unwrap()
                    .entity_id
            })
            .to_vec();
        (temp, library, works)
    }

    fn work(key: &str) -> PhoneWork {
        PhoneWork {
            provider: "pixiv".into(),
            key: key.into(),
        }
    }

    fn members(library: &Library, collection: LibraryId) -> Vec<LibraryId> {
        let all = library.collections().unwrap();
        let found = all.into_iter().find(|c| c.id == collection).unwrap();
        found.members.into_iter().map(|m| m.work_id).collect()
    }

    #[test]
    fn the_same_request_counts_once_even_after_the_shelf_changed_it_back() {
        let (_temp, library, works) = shelf();
        let request = phone_request(LibraryId::now_v7());
        let edit = PhoneEdit::WatchWork {
            work: work("1"),
            watching: true,
        };
        let apply = |request, since| library.apply_phone_edit(request, &edit, since).unwrap();
        assert_eq!(apply(request, None), PhoneEditOutcome::Applied);
        let watching = || library.user_state(works[0], library.id).unwrap().watching;
        assert!(watching());
        let since = library.request_sequence(request).unwrap().unwrap();
        // この棚で外したら、同じ頼みの送り直しでも、その前に頼まれていた別の頼みでも戻さない。
        let state = library.user_state(works[0], library.id).unwrap();
        library
            .set_user_state(
                LibraryId::now_v7(),
                works[0],
                library.id,
                state.generation,
                UserStateChange {
                    favorite: None,
                    watching: Some(false),
                },
            )
            .unwrap();
        assert_eq!(apply(request, Some(since)), PhoneEditOutcome::Known);
        let other = phone_request(LibraryId::now_v7());
        assert_eq!(apply(other, Some(since)), PhoneEditOutcome::Overruled);
        assert!(!watching());
        // 分からないとき（比べる番号が無い）は、携帯の頼みを当てる。
        assert_eq!(apply(other, None), PhoneEditOutcome::Applied);
        assert!(watching());
        let missing = PhoneEdit::WatchWork {
            work: work("9"),
            watching: true,
        };
        assert_eq!(
            library
                .apply_phone_edit(phone_request(LibraryId::now_v7()), &missing, None)
                .unwrap(),
            PhoneEditOutcome::Missing
        );
        library.verify().unwrap();
    }

    #[test]
    fn a_target_is_added_then_only_switched_and_keeps_its_settings() {
        let (_temp, library, _) = shelf();
        let apply = |watching, since| {
            library
                .apply_phone_edit(
                    phone_request(LibraryId::now_v7()),
                    &PhoneEdit::WatchTarget {
                        target: "author".into(),
                        provider: "pixiv".into(),
                        key: "77".into(),
                        name: "作者".into(),
                        watching,
                    },
                    since,
                )
                .unwrap()
        };
        let watching = || library.is_watching("author", "pixiv", "77").unwrap();
        // 見張っていない相手を外しても、行を作らない。
        assert_eq!(apply(false, None), PhoneEditOutcome::Missing);
        assert!(library.watch_targets().unwrap().is_empty());
        assert_eq!(apply(true, None), PhoneEditOutcome::Applied);
        assert!(watching());
        let target = library.watch_targets().unwrap().remove(0);
        library
            .edit_watch(
                LibraryId::now_v7(),
                library.watch_generation().unwrap(),
                WatchEdit::Upsert {
                    target_type: "author".into(),
                    provider: "pixiv".into(),
                    key: "77".into(),
                    name: "作者".into(),
                    enabled: true,
                    options: serde_json::json!({"tags": ["a"]}),
                },
            )
            .unwrap();
        // この棚自身が後から変えた監視は、この棚の値のまま。
        assert_eq!(apply(false, Some(0)), PhoneEditOutcome::Overruled);
        assert!(watching());
        assert_eq!(apply(false, None), PhoneEditOutcome::Applied);
        assert!(!watching());
        let after = library.watch_targets().unwrap().remove(0);
        assert_eq!((after.id, after.options.contains('a')), (target.id, true));
        assert!(library.watched_keys(EntityKind::Person).unwrap().is_empty());
        library.verify().unwrap();
    }

    #[test]
    fn collections_are_made_and_changed_without_disturbing_the_rest() {
        let (_temp, library, works) = shelf();
        let request = phone_request(LibraryId::now_v7());
        let create = PhoneEdit::CreateCollection {
            title: "あとで".into(),
            works: vec![work("2"), work("9"), work("1")],
        };
        let applied = library.apply_phone_edit(request, &create, None).unwrap();
        assert_eq!(applied, PhoneEditOutcome::Applied);
        // 棚に無い作品は飛ばし、残りは渡した順に入る。
        assert_eq!(members(&library, request), [works[1], works[0]]);
        let change = |collection, add: &[&str], remove: &[&str]| {
            library
                .apply_phone_edit(
                    phone_request(LibraryId::now_v7()),
                    &PhoneEdit::CollectionWorks {
                        collection,
                        add: add.iter().map(|key| work(key)).collect(),
                        remove: remove.iter().map(|key| work(key)).collect(),
                    },
                    None,
                )
                .unwrap()
        };
        assert_eq!(
            change(request, &["1", "3"], &["2"]),
            PhoneEditOutcome::Applied
        );
        assert_eq!(members(&library, request), [works[0], works[2]]);
        assert_eq!(
            change(LibraryId::now_v7(), &["1"], &[]),
            PhoneEditOutcome::Missing
        );
        library.verify().unwrap();
    }
}
