//! 反映中の同じ取得元の版の編集だけを、挿絵の不足の判定へ反映する。
use super::reader_references::pixiv_binding;
use super::{BodyAssetReference, Error, Library, LibraryId, ReaderBody, ResourceScope, Result};
use piep_reader_render::image_reference::{image_references, ImageReference};
use rusqlite::{params, OptionalExtension};
use std::collections::BTreeSet;

// 明示した 1 ページ目と省略形を同じ指定として比べる。解釈できない指定は元の字句で残す。
fn key(reference: &ImageReference<'_>) -> String {
    reference
        .target
        .and_then(|target| pixiv_binding(target).ok().flatten())
        .and_then(|binding| reference_key(&binding))
        .unwrap_or_else(|| reference.raw.into())
}

fn reference_key(reference: &BodyAssetReference) -> Option<String> {
    match reference {
        BodyAssetReference::PixivUploaded { image_id } => Some(format!("uploaded:{image_id}")),
        BodyAssetReference::PixivIllustration {
            illustration_id,
            page,
        } => Some(format!("illustration:{illustration_id}:{page}")),
        _ => None,
    }
}

impl Library {
    /// 保存状態の読書用の対応を使い、表示できない指定を原本の字句で返す。
    pub(crate) fn pixiv_source_image_gaps(
        &self,
        work: LibraryId,
        snapshot: LibraryId,
    ) -> Result<Vec<String>> {
        let document = self.reader_document(work, ResourceScope::Snapshot(snapshot))?;
        let ReaderBody::PixivText(text) = document.body else {
            return Err(Error::ResourceUnavailable);
        };
        let mut held = BTreeSet::new();
        for binding in document.bindings {
            let Some(resource) = binding.resource else {
                continue;
            };
            let Some(file) = resource.file else {
                continue;
            };
            if file.length == 0
                || resource
                    .source_identity
                    .as_deref()
                    .is_some_and(super::is_pixiv_placeholder_image)
            {
                continue;
            }
            let mut present = true;
            for chunk in self.file(file.id)?.chunks {
                if !self.objects.has_object(chunk.id)? {
                    present = false;
                    break;
                }
            }
            if let Some(key) = reference_key(&binding.reference).filter(|_| present) {
                held.insert(key);
            }
        }
        let mut seen = BTreeSet::new();
        Ok(image_references(&text)
            .filter(|reference| !held.contains(&key(reference)) && seen.insert(reference.raw))
            .map(|reference| reference.raw.to_owned())
            .collect())
    }

    /// 原本の欠損は書き換えず、今読む編集でまだ表示する未解決の指定だけを返す。
    pub(crate) fn pixiv_references_left_by_active_edit(
        &self,
        work: LibraryId,
        snapshot: LibraryId,
        mut missing: Vec<String>,
    ) -> Result<Vec<String>> {
        if missing.is_empty() {
            return Ok(missing);
        }
        let revision = |snapshot: LibraryId| -> Result<Vec<u8>> {
            let conn = self.reader()?;
            conn.query_row("SELECT s.revision_id FROM revision_snapshots s JOIN works w ON w.id=s.entity_id JOIN external_identities x ON x.entity_id=w.id AND x.kind='work' AND x.provider='pixiv' WHERE s.entity_id=?1 AND s.id=?2 AND s.published=1", params![work.as_bytes().as_slice(), snapshot.as_bytes().as_slice()], |r|r.get(0)).optional()?.ok_or(Error::ResourceUnavailable)
        };
        let source_revision = revision(snapshot)?;
        let Some(active) = self.edit_state(work, self.id)?.active else {
            return Ok(missing);
        };
        let edit = self.edit(work, active)?;
        if revision(edit.base)? != source_revision {
            return Ok(missing);
        }
        let mut available = BTreeSet::new();
        for media in &edit.content.media {
            let file = self.file(media.file)?;
            let mut present = file.length > 0;
            for chunk in &file.chunks {
                present &= self.objects.has_object(chunk.id)?;
            }
            if present {
                available.insert(media.slot.as_str());
            }
        }
        let mut shown = BTreeSet::new();
        for block in &edit.content.blocks {
            let text = if block.kind == "image" {
                if block
                    .media_slot
                    .as_deref()
                    .is_some_and(|slot| available.contains(slot))
                {
                    continue;
                }
                block
                    .attrs
                    .get("sourceRef")
                    .and_then(serde_json::Value::as_str)
            } else {
                block.text.as_deref()
            };
            if let Some(text) = text {
                shown.extend(image_references(text).map(|reference| key(&reference)));
            }
        }
        missing.retain(|raw| {
            image_references(raw)
                .next()
                .filter(|reference| reference.raw == raw)
                .is_some_and(|reference| shown.contains(&key(&reference)))
        });
        Ok(missing)
    }
}

#[cfg(test)]
#[path = "pixiv_edit_gaps_tests.rs"]
mod tests;
