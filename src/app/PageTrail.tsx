import { createContext, useContext } from "react";
import { createPortal } from "react-dom";
import { Anchor, Text } from "@mantine/core";
import { useReturnTo } from "@/app/router";
import { Icons, IconSize } from "@/lib/icons";

/** 上の帯の、今どこにいるかを書く場所。帯の無い所（試験など）では null。 */
export const PageTrailSlot = createContext<HTMLElement | null>(null);

/**
 * 「作者 › みなと」のように、一覧へ戻る道と今見ている物の名前。
 *
 * 画面の先頭に置くと、上の帯の題と二重になり、見出しがその分だけ下がる。画面は何を書くかだけを
 * 決め、描く場所は帯が持つ。
 */
export function PageTrail({ parent, to, current }: { parent: string; to: string; current: string }) {
  const slot = useContext(PageTrailSlot);
  const returnTo = useReturnTo();
  const trail = (
    <nav className="page-trail" aria-label="今の場所">
      <Anchor component="button" type="button" size="sm" className="page-trail__parent" onClick={() => returnTo(to)}>{parent}</Anchor>
      <Icons.next size={IconSize.inline} aria-hidden />
      <Text size="sm" fw={650} className="page-trail__current" title={current} aria-current="page">{current}</Text>
    </nav>
  );
  return slot ? createPortal(trail, slot) : trail;
}
