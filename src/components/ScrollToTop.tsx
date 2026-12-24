import { useEffect, useState } from "react";
import { ActionIcon, Tooltip } from "@mantine/core";
import { Icons, IconSize } from "@/lib/icons";

/** 邪魔にならず、ボタンが欲しくなる程度に下。 */
const REVEAL_AFTER_PX = 900;

/**
 * 長い一覧の先頭へ戻る。
 *
 * 数千作品のライブラリは何画面分もの高さになり、ページをたどった後でスクロールバーを
 * 狙うのは難しい。ボタンは戻る先ができてから現れる。位置は右下で、下端の中央に出る
 * 選択バーを避ける。
 */
export function ScrollToTop({ containerId = "main-content", offsetBottom }: { containerId?: string; offsetBottom?: number }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const container = document.getElementById(containerId);
    if (!container) return;
    let frame = 0;
    const evaluate = () => setVisible(container.scrollTop > REVEAL_AFTER_PX);
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(evaluate);
    };
    evaluate();
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      container.removeEventListener("scroll", onScroll);
    };
  }, [containerId]);

  if (!visible) return null;
  return (
    <Tooltip label="最上部へ戻る" position="left" withArrow>
      <ActionIcon
        className="scroll-to-top"
        style={offsetBottom ? { bottom: `${offsetBottom}px` } : undefined}
        variant="default"
        radius="xl"
        size={44}
        aria-label="最上部へ戻る"
        onClick={() => {
          const container = document.getElementById(containerId);
          container?.scrollTo({ top: 0, behavior: "smooth" });
        }}
      >
        <Icons.up size={IconSize.nav} />
      </ActionIcon>
    </Tooltip>
  );
}
