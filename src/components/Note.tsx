import type { ReactNode } from "react";
import { Box, Group, Text } from "@mantine/core";
import { Icons, IconSize, type LucideIcon } from "@/lib/icons";

interface NoteProps {
  children: ReactNode;
  /** 最初の行だけでは足りないときに、何についての注記かを示す。 */
  title?: string;
  icon?: LucideIcon;
  mt?: string | number;
}

/**
 * 仕組みを説明する文章。
 *
 * 以前はすべて `Alert` で、それぞれが色を選んでいた。同じ種類の文が設定画面で青・緑・灰色に
 * 分かれ、意味のない色に意味があるように見えた。説明は状態ではない (成功も失敗も
 * 注意もない) ので色を付けず、`Alert` は本当に状態がある場合に残す。
 */
export function Note({ children, title, icon: Icon = Icons.help, mt }: NoteProps) {
  return (
    <Box className="note" mt={mt}>
      <Group gap={10} wrap="nowrap" align="flex-start">
        <Icon size={IconSize.menu} className="note__icon" aria-hidden />
        <Box miw={0}>
          {title && <Text size="sm" fw={700} className="note__title">{title}</Text>}
          <Text size="sm" c="dimmed" className="note__body">{children}</Text>
        </Box>
      </Group>
    </Box>
  );
}
