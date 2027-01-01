import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";

/** 組んだ携帯の画面。APK に入る物と同じ。 */
const DIST = path.resolve(import.meta.dirname, "../android/dist");
const ORIGIN = "http://phone.test";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };

const NOW = new Date(2026, 11, 31, 14, 32).getTime();
const HOUR = 3_600_000;
const iso = (at: number) => new Date(at).toISOString();

/** 揃っている・問題が重なっている・つながっていない・登録したばかりで何も無い。 */
export type PhoneState = "fine" | "trouble" | "offline" | "empty";

const scope = { libraryId: "4f1c2a90-77de-4b0e-9d35-0c51ab7e6f12", subjectId: "4f1c2a90-77de-4b0e-9d35-0c51ab7e6f12", syncEpoch: "b2e40d17-16c8-4f3a-8a21-5d9e30c4f7aa", connectionGeneration: 1 };
const readingScope = { libraryId: scope.libraryId, subjectId: scope.subjectId };
const uuid = (kind: number, index: number) => `00000000-0000-4000-8${String(kind).padStart(3, "0")}-${String(index).padStart(12, "0")}`;

const TITLES = [
  "放課後の温室と十一の鍵　第十三話　返された鍵", "放課後の温室と十一の鍵　第十二話　根の下", "冬の標本 二", "渡り廊下の幽霊は、進路希望の紙をまだ出していない",
  "五月病の竜を外に連れ出す方法を真剣に考えた結果、竜のほうが先に外へ出ていった話。あるいは、鍵のかかっていない檻について", "9月のまとめ", "夜",
  "境界線の向こう側で会いましょう　〜眠り姫と二人の測量士〜(3)", "RE:connect -the last transmission from an unregistered station-", "雨宿りの約束を三年後に果たしに来た人と、傘を返しそびれた人の話",
];
const TAGS = [["シリーズもの", "オリジナル", "学園", "温室", "鍵", "ミステリー", "友情", "連載中"], ["冬"], ["幽霊", "進路", "二人だけの秘密の合言葉がある作品", "短編"], ["SF", "ファンタジー", "長編", "連載", "境界線", "二人旅", "遺跡", "眠り姫"], []];
const AUTHORS = [["みなと", "8001"], ["sui", "8002"], ["三番目の椅子", "8003"], ["とても長い名前を名乗っている、週末だけ小説を書く人", "8004"]] as const;

/** 見本の作品。題・タグの数・作者の名前の長さを散らして、詰まり方の違いを一度に見る。 */
function works(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const [authorName, authorId] = AUTHORS[index % 7 === 2 ? 1 : index % 7 === 4 ? 3 : index % 7 === 6 ? 2 : 0];
    const source = index % 7 === 5 ? "fanbox" : "pixiv";
    const series = index % 10 < 2 ? ["放課後の温室と十一の鍵", "501"] : index % 10 === 7 ? ["境界線の向こう側で会いましょう", "502"] : null;
    return {
      id: uuid(1, index + 1), snapshotId: uuid(2, index + 1), source, sourceId: String(9000 + index), title: TITLES[index % TITLES.length], authorName, authorId,
      contentType: source === "fanbox" ? "article" : "novel", tags: TAGS[index % TAGS.length],
      excerpt: index % 4 === 3 ? null : "※この作品には一部、人を選ぶ描写が含まれます。苦手な方はご注意ください。\n境界線の測量に出た二人が、地図に無い塔で眠る姫を見つける話の三話目です。前の話を読んでいなくても、だいたい分かるように書きました。感想はいつでもお待ちしています。次の話は年明けに出す予定です。",
      textLength: [11410, 12033, 7431, 24810, 128693, 960, 40, 24810, 19387, 7431][index % 10], assetCount: [0, 0, 4, 1, 0, 23, 0, 4, 0, 0][index % 10], hasCover: index % 5 !== 3,
      currentVersion: index % 6 === 1 ? 3 : 1, edited: index === 2, editId: index === 2 ? uuid(3, 1) : null, favorite: index % 3 === 0, favoriteGeneration: "1", watching: index % 4 === 0,
      seriesTitle: series?.[0] ?? null, seriesId: series?.[1] ?? null, sourceCreatedAt: iso(NOW - (index * 40 + 5) * HOUR), savedAt: iso(NOW - (index * 9 + 2) * HOUR),
    };
  });
}

type Answers = Record<string, unknown>;

function answers(state: PhoneState): Answers {
  const empty = state === "empty";
  const trouble = state === "trouble";
  const offline = state === "offline";
  const items = empty ? [] : works(60);
  const collection = (index: number, name: string, overrides: object = {}) => ({ id: uuid(4, index), name, description: null, collectionKind: "manual", memberCount: 9, availableCount: 9, textLength: 94_648, updatedAt: NOW - 200 * HOUR, coverMode: "auto", coverRevision: 1, hasSingleCover: false, hasFileCover: false, coverTiles: items.slice(index, index + 4).map(({ source, sourceId, title, authorName, hasCover }) => ({ source, sourceId, title, authorName, hasCover })), ...overrides });
  const collections = empty ? [] : [collection(1, "時計と終点の話", { collectionKind: "ordered", memberCount: 8, availableCount: 7, description: "順番に読むと、最後の一編で最初の一行の意味が分かる。" }), collection(2, "温室と庭の話"), collection(3, "いつか、時間がたっぷりある日にまとめて読み返したい長い話だけを集めた棚", { memberCount: 128, availableCount: 128 }), collection(4, "短い話", { memberCount: 1, availableCount: 1 })];
  const entity = (source: string, sourceKey: string, displayName: string, overrides: object = {}) => ({ source, sourceKey, displayName, count: 128, description: null, sampleTitle: TITLES[0], hasCover: true, isConcluded: null, watching: true, authorName: null, textLength: 1_482_300, latestSavedAt: NOW - 5 * HOUR, unsavedCount: 0, ...overrides });
  const people = empty ? [] : AUTHORS.map(([name, key], index) => entity(index === 1 ? "fanbox" : "pixiv", key, name, { count: [128, 1, 34, 7][index], hasCover: index !== 2, watching: index % 2 === 0 }));
  const series = empty ? [] : [entity("pixiv", "501", "放課後の温室と十一の鍵", { count: 12, isConcluded: false, authorName: "みなと", unsavedCount: 3 }), entity("pixiv", "502", "境界線の向こう側で会いましょう", { count: 7, isConcluded: true, watching: false, authorName: "sui" }), entity("fanbox", "503", "五月病の竜を外に連れ出す方法を真剣に考えた結果、竜のほうが先に外へ出ていった話", { count: 1, hasCover: false, watching: false })];
  const detail = (kind: string, source: string, key: string) => {
    const found = (kind === "people" ? people : series).find((item) => item.source === source && item.sourceKey === key) ?? entity(source, key, "みなと");
    return { source, sourceKey: key, displayName: found.displayName, description: "学園ものと、少し不思議な話を書いています。長編は毎週金曜の夜に更新します。リクエストは今は受け付けていません。感想は一つずつ読んでいます。\n連絡は下のリンクからお願いします。", workCount: found.count, hasCover: found.hasCover, hasBanner: kind === "people" && key === "8001", isConcluded: found.isConcluded, publishedCount: kind === "series" ? 15 : null, links: kind === "people" ? ["https://x.com/example_minato】※更新のお知らせ", "https://skeb.jp/@example_minato", "https://a-rather-long-host-name.example.com/profile"] : [], tags: TAGS.flat().slice(0, 14).map((name, index) => ({ name, count: 40 - index * 2 })), seriesCount: kind === "people" ? 9 : null, watching: found.watching, collections: collections.slice(0, 2), reading: kind === "series" && items.length ? { total: found.count, finished: 3, next: { work: items[1], position: 4, readAt: NOW - 26 * HOUR } } : null };
  };
  const save = (index: number, status: string, overrides: object = {}) => ({ requestId: uuid(5, index), source: "pixiv", sourceId: String(7000 + index), status, reason: null, title: TITLES[index % TITLES.length], createdAt: NOW - index * HOUR, updatedAt: NOW - index * HOUR, ...overrides });
  const run = (source: string, overrides: object = {}) => ({ source, newWorksOnly: true, target: null, status: "completed", processed: 337, totals: 337, saved: 4, errors: 0, held: 0, ...overrides });
  const saved = items.slice(0, empty ? 0 : 9).map((work, index) => ({ work, readingScope, people: [{ source: work.source, key: work.authorId, role: "author", displayName: work.authorName }], series: work.seriesId ? [{ source: work.source, key: work.seriesId, title: work.seriesTitle, contentOrder: 3 }] : [], savedAtMs: NOW - index * 5 * HOUR, pageCount: 4, collections: index < 2 ? [collections[0]] : [], collectionPositions: {}, hasAuthorCover: true }));
  const paragraph = "<p>雨が止むころ、窓辺に置いた本の表紙が少しだけ明るくなった。読みかけのページには、昨夜は気づかなかった短い一文がある。</p><p>急いで先へ進む必要はない。指先で栞の端をそろえ、もう一度、最初の行に目を戻した。</p>";
  return {
    pc_connection_status: { paired: true, reachable: !offline, url: "https://server.example.net", deviceName: "通勤用の携帯", issue: offline ? "offline" : null, capabilities: [], shelf: offline ? undefined : { scope, readerBundle: true, mutations: true } },
    works: items, people, series, collections, saved,
    details: Object.fromEntries([["people", people], ["series", series]].flatMap(([kind, list]) => (list as typeof people).map((item) => [`${kind as string}:${item.source}:${item.sourceKey}`, detail(kind as string, item.source, item.sourceKey)]))),
    fallbackDetail: detail("people", "pixiv", "8001"),
    pages: Array.from({ length: 4 }, (_, page) => ({ page, pageCount: 4, html: `<h2>第${page + 1}章　雨のあと</h2>${paragraph.repeat(6)}<p><img data-asset-id="${page}" width="${page % 2 ? 600 : 1200}" height="900" alt="挿絵"></p>${paragraph.repeat(6)}`, totalPlainTextChars: 24810, sourcePageStarts: [0, 1, 2, 3] })),
    pc_save_requests: { allowed: true, refused: [], waiting: trouble ? [{ requestId: uuid(6, 1), source: "pixiv", sourceId: "7100", title: null }] : [], items: empty ? [] : trouble ? [save(3, "attention", { reason: "auth_required", source: "fanbox" }), save(4, "attention", { reason: "restricted" }), save(5, "saved", { reason: "incomplete" })] : [save(3, "saving"), save(1, "accepted"), save(0, "saved"), save(2, "saved"), save(5, "saved")] },
    pc_update_history: empty ? [] : Array.from({ length: 14 }, (_, index) => ({ startedAt: NOW - (2.5 + index * 6) * HOUR, runs: [run(index % 4 === 3 ? "fanbox" : "pixiv", trouble && index === 3 ? { status: "auth_required" } : { saved: index % 3 ? 0 : 4 })] })),
    pc_epubs: empty ? [] : (trouble ? ["expired", "failed", "ready"] : ["building", "ready", "ready"]).map((status, index) => ({ requestId: uuid(8, index), kind: index ? "work" : "collection", targetId: uuid(4, 1), title: ["時計と終点の話", "放課後の温室と十一の鍵　第十三話　返された鍵", "冬の標本 二"][index], template: "auto", writingMode: null, shrinkImages: true, status, done: 3, total: index ? 1 : 9, missing: trouble && index === 2 ? 2 : 0, skippedImages: 0, fileName: "本.epub", size: 13_002_342, createdAt: NOW - index * HOUR, readyUntil: status === "ready" ? NOW + 5 * 24 * HOUR : null })),
    epub_downloaded: empty ? [] : [{ requestId: uuid(8, 2), title: "冬の標本 二", fileName: "冬の標本 二.epub", size: 13_002_342 }],
    pc_update_check: { allowed: true, sources: empty ? [] : ["pixiv", "fanbox"], checking: false, next: empty ? null : NOW + 3.5 * HOUR, enabled: true, schedules: empty ? [] : ["pixiv", "fanbox"].map((source, index) => ({ plan: { source, newWorksHours: index ? 24 : 6, revisionDays: 7, dailySaves: 300 }, savedToday: trouble && !index ? 300 : index ? 0 : 6, nextNewWorks: NOW + 3.5 * HOUR, nextRevisions: NOW + 12 * HOUR })), last: empty ? null : { startedAt: NOW - 2.5 * HOUR, runs: trouble ? [run("pixiv", { status: "paused", processed: 202, errors: 2 }), run("fanbox", { status: "auth_required", processed: 0, totals: 12, saved: 0 })] : [run("pixiv"), run("fanbox", { processed: 12, totals: 12, saved: 0 })] } },
    shelfReading: items.slice(3, 9).map((work, index) => ({ key: { scope: readingScope, workId: work.id }, snapshotId: work.snapshotId, editId: work.editId, page: 1, position: null, progress: [0.42, 0.08, 0.9][index % 3], finished: false, shelved: true, readAt: NOW - index * 7 * HOUR, work: { ...work, readingScope } })),
  };
}

/** ページの中で動く偽のネイティブ側。渡せるのは値だけなので、応答を引く手順だけをここに書く。 */
function installPhone({ data, unreachable }: { data: Answers; unreachable: boolean }) {
  type Item = Record<string, any>;
  const list = data.works as Item[];
  const lists = data as Record<string, Item[]>;
  const byId = (id: unknown) => list.find((work) => work.id === id) ?? list[0];
  const page = (items: Item[], args: Item) => { const start = Number(args.offset ?? args.cursor ?? 0); const size = Number(args.limit ?? 20); return { items: items.slice(start, start + size), nextCursor: start + size < items.length ? String(start + size) : null, totalEstimate: items.length, indexComplete: true }; };
  const calls: [string, Item][] = [];
  const answer = (command: string, args: Item): unknown => {
    switch (command) {
      case "pc_search": {
        const { text = "", favorite, revision, acquisition, tag = [] } = args.criteria as Item;
        return page(list.filter((work) => (!text || work.title.includes(text)) && (!favorite || work.favorite) && (!acquisition || work.id === list[4]?.id) && (!revision || (work.currentVersion > 1) === (revision === "revised")) && (tag as string[]).every((name) => work.tags.includes(name)) && (!args.scope || work[args.scope.kind === "person" ? "authorId" : "seriesId"] === args.scope.key)), args);
      }
      case "pc_remove_epub": return data.pc_epubs = lists.pc_epubs.filter((item) => item.requestId !== args.book);
      case "pc_order_epub": { const book = { ...args.order, title: "放課後の温室と十一の鍵", status: "waiting", done: 0, total: 0, missing: 0, skippedImages: 0, fileName: null, size: 0, createdAt: Date.now(), readyUntil: null }; data.pc_epubs = [book, ...lists.pc_epubs]; return book; }
      case "pc_work_revision": {
        const latest = lists.works.some((item) => item.snapshotId === args.snapshot);
        const lines = Array.from({ length: 40 }, (_, line) => `${line + 1}日目の朝、測量士は霧の中へ杭を打ち直しに出かけた。`);
        if (latest) { lines[6] = "7日目の朝、二人は霧の外へ杭を打ち直しに出かけた。"; lines.splice(25, 0, "だれも見ていないところで、地図の端が少しだけめくれた。"); }
        return { text: lines.join("\n"), metadata: { title: latest ? "放課後の温室と十一の鍵　改" : "放課後の温室と十一の鍵", caption: latest ? "続きを書き足しました。" : "", author: "みなと", series: null, bodyStructure: null, tags: latest ? ["学園", "長編"] : ["学園"], publishedAt: "2026-01-01T00:00:00Z", updatedAt: null, assetsKnown: true, assets: latest ? [{ key: "images:1", kind: "images", label: "1.jpg", source: "sha256:1", available: true, contentHash: "1" }] : [] } };
      }
      case "pc_work": { const work = byId(args.work); return { work, people: [{ source: work.source, key: work.authorId, role: "author", displayName: work.authorName }], series: work.seriesId ? [{ source: work.source, key: work.seriesId, title: work.seriesTitle, contentOrder: 3 }] : [], versions: Array.from({ length: work.currentVersion }, (_, index) => ({ snapshotId: index + 1 === work.currentVersion ? work.snapshotId : `00000000-0000-4000-8007-00000000000${index}`, version: index + 1, textLength: work.textLength - (work.currentVersion - index - 1) * 320, savedAt: work.savedAt })), editBaseVersion: work.edited ? 1 : null, missingImages: work.id === list[0]?.id ? 3 : 0, hold: work.id === list[4]?.id ? "unavailable" : null, notes: [{ kind: "synopsis", text: "閉ざされた温室の鍵を探す二人が、十一本目の鍵にだけ合う扉を見つけるまで。\n雨の放課後に始まり、学園祭の前の夜に終わる。", createdAt: new Date(Date.now() - 108_000_000).toISOString() }, { kind: "recap", text: "前の話では、測量士が霧の中で杭を一本見失った。", createdAt: new Date(Date.now() - 108_000_000).toISOString() }] }; }
      case "pc_entities": { const filters: Record<string, (item: Item) => boolean> = { watching: (item) => item.watching, pixiv: (item) => item.source === "pixiv", fanbox: (item) => item.source === "fanbox", ongoing: (item) => item.isConcluded === false, concluded: (item) => item.isConcluded === true }; const keep = filters[args.view.filter] ?? (() => true); const all = lists[args.kind].filter((item) => (!args.text || item.displayName.includes(args.text)) && keep(item)); return { items: all, nextOffset: null, total: all.length }; }
      case "pc_entity_detail": return (data.details as Item)[`${args.kind}:${args.source}:${args.key}`] ?? data.fallbackDetail;
      case "pc_entity_series": return { items: lists.series, nextCursor: null, total: lists.series.length };
      case "pc_collections": return { items: lists.collections, nextCursor: null };
      case "pc_collection": return { ...(lists.collections.find((item) => item.id === args.collection) ?? lists.collections[0]), members: list.slice(0, 8).map((work, position) => ({ title: work.title, authorName: work.authorName, position, work: position === 5 ? null : work })), nextCursor: null, reading: list.length ? { total: 7, finished: 0, next: { work: list[0], position: 1, readAt: null } } : null };
      case "pc_work_collections": return args.work === list[0]?.id ? lists.collections.slice(0, 1) : [];
      case "pc_work_neighbors": return list.length ? [{ title: "放課後の温室と十一の鍵", position: 3, total: 9, previous: list[1], next: list[0] }] : [];
      case "pc_work_next_reads": return list.length ? [{ kind: "author", collection: null, title: "みなと", works: list.slice(4, 7).map((work) => ({ work, sharedTags: [] })) }, { kind: "similar", collection: null, title: "", works: list.slice(7, 10).map((work) => ({ work, sharedTags: ["学園"] })) }] : [];
      case "pc_lookup_work": { const work = list.find((item) => item.source === args.provider && item.sourceId === args.key); if (!work) throw { code: "not_found", message: "見つかりません" }; return work; }
      case "pc_suggest": return { items: [{ kind: "author", label: "みなと", value: "8001", count: 128, exactMatch: false, source: "pixiv", sourceKey: "8001" }, { kind: "tag", label: "学園", value: "学園", count: 42, exactMatch: false, source: null, sourceKey: null }, { kind: "title", label: list[0]?.title, value: "9000", count: null, exactMatch: false, source: "pixiv", sourceKey: list[0]?.id }] };
      case "pc_set_favorite": { byId(args.work).favorite = args.favorite; return { favorite: args.favorite, generation: "2", conflict: false }; }
      case "pc_watch_work": { byId(args.work).watching = args.watching; return { watching: args.watching }; }
      case "pc_watch_target": { const found = (data.details as Item)[`${args.kind === "author" ? "people" : "series"}:${args.source}:${args.key}`]; if (found) found.watching = args.watching; return { watching: args.watching }; }
      case "pc_create_collection": return { id: "00000000-0000-4000-8004-000000000009" };
      case "pc_change_collection": return { id: args.collection };
      case "pc_request_saves": return { accepted: (args.works as Item[]).length, refused: [], waiting: 0, message: null };
      case "pc_withdraw_saves": { const saves = data.pc_save_requests as Item; for (const kind of ["items", "waiting"]) saves[kind] = saves[kind].filter((item: Item) => !args.requestIds.includes(item.requestId)); return null; }
      case "pc_cancel_update_check": return { ...(data.pc_update_check as Item), checking: false };
      case "pc_saved_works": return (args.ids as string[]).filter((_, index) => index % 3 === 0);
      case "pc_set_update_schedule": { const check = data.pc_update_check as Item; check.enabled = args.settings.enabled; for (const plan of args.settings.plans) check.schedules.find((item: Item) => item.plan.source === plan.source).plan = plan; return check; }
      case "pc_start_update_check": return { ...(data.pc_update_check as Item), checking: true };
      case "pc_open": { const work = byId(args.work); return { key: `open-${work.id}`, entityId: work.id, view: args.view, edited: work.edited, pageCount: 4, sourcePageStarts: [0, 1, 2, 3], totalPlainTextChars: 24810, outline: [0, 1, 2, 3].map((index) => ({ page: index + 1, index: 0, title: `第${index + 1}章　雨のあと` })) }; }
      case "pc_page": return lists.pages[args.page];
      case "offline_get_page": { const { work, readingScope } = lists.saved.find((item) => item.work.id === args.workId) ?? lists.saved[0]; return { ...lists.pages[args.page], generation: "1", readingScope, snapshotId: work.snapshotId, editId: work.editId }; }
      case "offline_get_outline": return [0, 1, 2, 3].map((index) => ({ page: index + 1, index: 0, title: `第${index + 1}章　雨のあと` }));
      case "offline_list_works": return lists.saved;
      case "offline_list_issues": return [];
      case "offline_search_text": return lists.saved.slice(0, 2).map((item) => ({ workId: item.work.id, page: 2, snippet: "窓辺に置いた本の表紙が少しだけ明るくなった。読みかけのページには", pages: 3 }));
      case "offline_save_shelf_work": return { ...lists.saved[0], work: byId(args.work) };
      case "reading_local_shelf": return args.finished ? [] : data.shelfReading;
      case "reading_local_marks": return (data.shelfReading as Item[]).map((row: Item) => ({ workId: row.key.workId, snapshotId: row.snapshotId, editId: row.editId, progress: row.progress, finished: row.finished }));
      case "reading_local_get": return null;
      case "app_update_installed_version": case "plugin:app|version": return "0.49.0";
      case "app_update_check": return { current: "0.49.0", latest: "0.49.0", available: false };
      case "plugin:event|listen": return 1;
      default: return data[command] ?? null;
    }
  };
  Object.assign(window, {
    isTauri: true,
    phoneCalls: calls,
    __TAURI_INTERNALS__: {
      transformCallback: () => 1,
      convertFileSrc: (file: string) => `/pcimg/${encodeURIComponent(file)}`,
      invoke: async (command: string, args: Item = {}) => {
        calls.push([command, args]);
        if (unreachable && command.startsWith("pc_") && command !== "pc_connection_status") throw { code: "offline", message: "サーバーに接続できません" };
        return structuredClone(answer(command, args));
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => undefined },
    piepAndroidBooks: { open: () => "started", share: () => "started", save: () => "started" },
    piepAndroidClipboard: { read: () => "題名 https://www.pixiv.net/novel/show.php?id=42" },
    piepAndroidBrowser: { open() {}, place() {}, show() {}, back() {}, forward() {}, reload() {}, read() {} },
    piepAndroidNotices: { status: () => JSON.stringify({ enabled: true, allowed: true, checkedAt: Date.now() - 600_000, issue: null, updates: true }), turnOn() {}, turnOff() {}, soon() {}, seen() {}, openSettings() {}, turnOnUpdates() {}, turnOffUpdates() {}, seenUpdate() {}, takeOpened: () => null },
  });
}

/** 表紙の代わりの絵。同じ作品はいつも同じ色になる。 */
function cover(name: string): string {
  const hue = [...name].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 360, 7);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${name.includes("banner") ? "300 80" : "90 128"}"><rect width="300" height="128" fill="hsl(${hue} 45% 78%)"/><circle cx="46" cy="50" r="24" fill="hsl(${(hue + 60) % 360} 55% 55%)"/><rect y="104" width="300" height="24" fill="hsl(${hue} 40% 35%)"/></svg>`;
}

/** 携帯の画面を、偽のサーバーと端末の記録で開けるようにする。`origin` を渡すと開発サーバーの画面を使う。 */
export async function servePhone(page: Page, state: PhoneState, origin?: string): Promise<void> {
  if (!origin && !existsSync(path.join(DIST, "index.html"))) throw new Error("携帯の画面が組まれていません。npm --prefix android run build を先に実行してください");
  await page.clock.setFixedTime(NOW);
  await page.addInitScript(installPhone, { data: answers(state), unreachable: state === "offline" });
  await page.route("**/pcimg/**", (route) => {
    const name = decodeURIComponent(new URL(route.request().url()).pathname);
    return route.fulfill({ body: cover(name), contentType: "image/svg+xml" });
  });
  if (!origin) await page.route(`${ORIGIN}/**`, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith("/pcimg/")) return route.fallback();
    const file = path.join(DIST, pathname === "/" ? "index.html" : pathname);
    return route.fulfill(existsSync(file) ? { body: readFileSync(file), contentType: TYPES[path.extname(file)] ?? "application/octet-stream" } : { status: 404 });
  });
  await page.goto(origin ?? `${ORIGIN}/`);
}

/** 端末の文字の大きさを変えた時の見え方。WebView は、画面が決めた文字の大きさに端末の倍率をそのまま掛ける。 */
export async function enlargeText(page: Page, scale: number): Promise<void> {
  await page.evaluate((value) => {
    const sizes = [...document.body.querySelectorAll<HTMLElement>("*")].map((node) => [node, Number.parseFloat(getComputedStyle(node).fontSize)] as const);
    for (const [node, size] of sizes) node.style?.setProperty("font-size", `${size * value}px`, "important");
  }, scale);
}
