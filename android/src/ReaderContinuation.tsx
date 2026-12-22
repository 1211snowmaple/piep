import { useAppNavigation } from "./appHistory";
import { sameReadingScope, type PcWork } from "./pcApi";
import { neighborWorks, useReadingOrder } from "./readingOrder";
import { connectedShelf } from "./shelf";

/** 案内があるときは、案内の手前までを本文の末尾とする。 */
export function readerContentEnd(viewport: HTMLElement): number {
  const continuation = viewport.firstElementChild?.lastElementChild;
  const end = continuation?.classList.contains("reader-continuation")
    ? viewport.scrollTop + continuation.getBoundingClientRect().top - viewport.getBoundingClientRect().top
    : viewport.scrollHeight;
  return Math.max(0, end - viewport.clientHeight);
}

export function ReaderContinuation({ work }: { work: PcWork }) {
  const navigation = useAppNavigation();
  const shelf = connectedShelf();
  const next = neighborWorks(useReadingOrder(work, navigation.canBrowseServer), "next");
  if (!navigation.canBrowseServer || !shelf || !sameReadingScope(work.readingScope, shelf)) return null;
  const { seriesId, authorId } = work;
  const tags = [...new Set(work.tags)].slice(0, 3);
  if (!seriesId && !authorId && !tags.length && !next.length) return null;
  return <section className="reader-continuation" aria-label="次に読む作品を探す">
    <h2>次に読む作品を探す</h2>
    {next.map(({ work: following, label, place }) => <button type="button" className="reader-continuation-next" key={following.id} onClick={() => navigation.push({ reader: { kind: "online", work: following }, detail: null })}><small>{label} · {place}</small><span>{following.title}</span></button>)}
    <div className="reader-continuation-links">
      {seriesId && <button type="button" onClick={() => navigation.openEntity("series", work.source, seriesId, work.seriesTitle ?? "シリーズ")}>シリーズの作品</button>}
      {authorId && <button type="button" onClick={() => navigation.openEntity("person", work.source, authorId, work.authorName)}>同じ作者の作品</button>}
      {tags.map((tag) => <button type="button" key={tag} onClick={() => navigation.openTag(tag)}>同じタグ「{tag}」</button>)}
    </div>
  </section>;
}
