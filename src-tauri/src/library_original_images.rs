//! 棚で、縮小版のまま保存されている pixiv の表紙・挿絵と FANBOX の表紙を探す。
//!
//! 取り直しそのものは、保存済みの応答に原寸の在り処を足して保存し直す（`commands::downloader` の
//! 保存と同じ道）。棚は画質の違いを版の違いとして扱わないので、保存し直しても版は増えない
//! （保存状態が一つ増え、同じ画像の原寸が今の画像になる）。

use crate::downloader::pixiv_originals::{can_find_pixiv_original, is_reduced_fanbox_cover};
use crate::library::{Library, LibraryId, Result};
use std::collections::{BTreeMap, BTreeSet};

/// 縮小版の画像を持つ作品。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReducedShelfWork {
    pub work: LibraryId,
    pub covers: usize,
    pub illustrations: usize,
}

impl Library {
    /// 今の版に縮小版の画像が残っている作品（作品の ID 順）。pixiv の表紙・挿絵と、FANBOX の表紙。
    ///
    /// 今の保存版の画像に結び付いた URL を読み、原寸候補を組み立てられる画像を数える。
    pub fn reduced_works(&self) -> Result<Vec<ReducedShelfWork>> {
        let conn = self.reader()?;
        let mut stmt = conn.prepare(
            "SELECT c.entity_id, sm.slot, sm.role, m.provider, o.url FROM entity_current c
             JOIN library_items li ON li.work_id=c.entity_id
             JOIN snapshot_media sm ON sm.snapshot_id=c.snapshot_id AND sm.role IN ('cover','illustration')
             JOIN media_renditions r ON r.id=sm.rendition_id AND r.quality<>'original'
             JOIN source_media m ON m.id=sm.media_id
              AND (m.provider='pixiv' OR (m.provider='fanbox' AND sm.role='cover'))
             JOIN media_observations o ON o.rendition_id=r.id AND o.url IS NOT NULL",
        )?;
        let mut works: BTreeMap<LibraryId, ReducedShelfWork> = BTreeMap::new();
        let mut counted = BTreeSet::new();
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, Vec<u8>>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?;
        for row in rows {
            let (work, slot, role, provider, url) = row?;
            let can_find_original = match provider.as_str() {
                "pixiv" => can_find_pixiv_original(&url),
                "fanbox" => is_reduced_fanbox_cover(&url),
                _ => false,
            };
            if !can_find_original {
                continue;
            }
            let work = LibraryId::from_slice(&work)
                .map_err(|_| crate::library::Error::Integrity("作品の ID が不正です".into()))?;
            if !counted.insert((work, slot)) {
                continue;
            }
            let entry = works.entry(work).or_insert(ReducedShelfWork {
                work,
                covers: 0,
                illustrations: 0,
            });
            if role == "cover" {
                entry.covers += 1;
            } else {
                entry.illustrations += 1;
            }
        }
        Ok(works.into_values().collect())
    }
}

#[cfg(test)]
#[path = "library_original_images_tests.rs"]
mod tests;
