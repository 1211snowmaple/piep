import { useEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { Anchor, Box, Group } from "@mantine/core";

/**
 * ページが説明文だらけにならず、作品やプロフィールが何なのかは分かる量。4 行はおおむね
 * 人が実際に書く最初の段落で、それを超えると更新履歴・販売先のリンク・注意書きが
 * 何百行も続く。
 */
const DEFAULT_LINES = 4;

interface ExpandableTextProps {
  /** 元がリッチテキストのときの、サニタイズ済みの markup。`children` より優先する。 */
  html?: string;
  children?: ReactNode;
  /** 折りたたんでいる間に見せる量。 */
  lines?: number;
  className?: string;
  style?: CSSProperties;
  maw?: number | string;
  mt?: string | number;
  onClick?: (event: MouseEvent<HTMLDivElement>) => void;
  /** 何を広げるのかを、動いたものが見えない人に伝える。 */
  label?: string;
}

/**
 * 長い文章を読める高さに折りたたみ、残りを見る手段を付ける。
 *
 * 両極端はどちらも失敗だった。作品の説明は 3 行で切れて省略記号で終わり、残りは
 * 元のサイトでしか読めなかった。一方、作者のプロフィールは全文を出して、作品を
 * 画面の下へ追いやっていた。多作の作者は両方を書くので、固定の行数で切るのも
 * 切らないのも合わない。
 *
 * 操作は実際に隠れているものがあるときだけ出す。2 行の説明の下に「続きを読む」があると、
 * 押しても何も起きないボタンになる。
 */
export function ExpandableText({
  html,
  children,
  lines = DEFAULT_LINES,
  className,
  style,
  maw,
  mt,
  onClick,
  label = "全文",
}: ExpandableTextProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);

  useEffect(() => {
    // 折りたたんでいる間しか意味がない。開くと要素は中身とちょうど同じ高さになり、
    // 隠れたものはないと答える。
    if (expanded) return;
    const element = ref.current;
    if (!element) return;
    const measure = () => setOverflowing(element.scrollHeight - element.clientHeight > 2);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // ウィンドウが狭くなると同じ文章が行数を増やして折り返すので、隠れるかどうかは
    // 文章だけでなく幅にも左右される。
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [children, expanded, html]);

  const body = (
    <Box
      ref={ref}
      className={`expandable-text${className ? ` ${className}` : ""}`}
      data-collapsed={expanded ? undefined : true}
      style={{ "--expandable-lines": lines, ...style } as CSSProperties}
      onClick={onClick}
      {...(html === undefined ? { children } : { dangerouslySetInnerHTML: { __html: html } })}
    />
  );

  return (
    <Box maw={maw} mt={mt} className="expandable">
      {body}
      {/* 切れた最後の行が終わる右端にそろえ、ボタンではなくリンクとして描く。文章をその場で
          見せるのはリンクの見た目の役目で、枠のあるボタンは作品への操作に見えた。 */}
      {(overflowing || expanded) && (
        <Group justify="flex-end" mt={2}>
          <Anchor
            component="button"
            type="button"
            size="sm"
            className="expandable__toggle"
            aria-expanded={expanded}
            aria-label={expanded ? `${label}をたたむ` : `${label}を表示`}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? "たたむ" : "続きを読む"}
          </Anchor>
        </Group>
      )}
    </Box>
  );
}
