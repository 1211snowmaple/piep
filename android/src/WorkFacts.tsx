import { formatNumber } from "@shared/format";
import type { LucideIcon } from "@shared/icons";
import { Icons } from "./icons";
import type { PcWork } from "./pcApi";
import { longDate } from "./workText";

type WorkFact = { key: string; icon: LucideIcon; text: string; /** 押すと中身を開ける事実。 */ onOpen?: () => void };

/**
 * 作品の事実を文の続きのように一列に流す。数字が四つ五つしかないのに升目で区切ると、
 * 表を読まされる形になる。デスクトップ版の詳細の見出しと同じ並べ方。
 */
export function WorkFacts({ items }: { items: WorkFact[] }) {
  if (!items.length) return null;
  return <ul className="work-facts">{items.map(({ key, icon: Icon, text, onOpen }) => <li key={key}>{onOpen
    ? <button type="button" aria-haspopup="dialog" onClick={onOpen}><Icon aria-hidden="true" />{text}<Icons.next aria-hidden="true" /></button>
    : <><Icon aria-hidden="true" />{text}</>}</li>)}</ul>;
}

/** 語ることがない項目は出さない。画像のない作品に「画像 0 枚」とは書かない。 */
export function workFacts(work: PcWork, pageCount?: number): WorkFact[] {
  const published = longDate(work.sourceCreatedAt);
  const facts: WorkFact[] = [];
  if (published) facts.push({ key: "published", icon: Icons.publishedDate, text: `公開 ${published}` });
  if (work.textLength > 0) facts.push({ key: "length", icon: Icons.textLength, text: `${formatNumber(work.textLength)}字` });
  if (work.assetCount > 0) facts.push({ key: "assets", icon: Icons.assets, text: `画像 ${formatNumber(work.assetCount)}枚` });
  if (pageCount && pageCount > 1) facts.push({ key: "pages", icon: Icons.read, text: `${pageCount}ページ` });
  if (work.currentVersion > 1) facts.push({ key: "version", icon: Icons.versionHistory, text: `第${work.currentVersion}版` });
  return facts;
}
