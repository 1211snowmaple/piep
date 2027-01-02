import { useState } from "react";
import { UnstyledButton } from "@mantine/core";
import { Icons, IconSize } from "@/lib/icons";

/** カードと行の「読む」。作品のカードと同じ形。カードを開く操作とは分ける。 */
export function CardReadButton({ onRead }: { onRead: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <UnstyledButton
      className="work-card__read"
      disabled={busy}
      onClick={(event) => { event.preventDefault(); event.stopPropagation(); setBusy(true); void onRead().finally(() => setBusy(false)); }}
    >
      <Icons.read size={IconSize.menu} />読む
    </UnstyledButton>
  );
}
