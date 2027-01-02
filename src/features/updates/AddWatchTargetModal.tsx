import { useState } from "react";
import { Button, Modal, SegmentedControl, Select, Stack, Text, TextInput } from "@mantine/core";
import { useForm } from "@mantine/form";
import { ActionRow } from "@/components/ActionRow";
import { describeDownloadTarget } from "@/features/browser/downloadCandidates";
import { errorMessage } from "@/lib/format";
import { providers } from "@/lib/providers";
import type { WatchGroup } from "@/types/library";

export type TargetValues = { targetType: string; source: string; sourceKey: string; displayName: string };

const sourceOptions = Object.values(providers)
  .filter((provider) => provider.capability === "available")
  .map(({ id, label }) => ({ value: id, label }));

const URL_TARGETS: Partial<Record<string, Pick<TargetValues, "targetType" | "source">>> = {
  pixiv_user: { source: "pixiv", targetType: "author" },
  pixiv_series: { source: "pixiv", targetType: "series" },
  fanbox_creator: { source: "fanbox", targetType: "author" },
};

/** 貼り付けた URL から、種類・取得元・ID を読む。URL でなければ `null`。 */
export function watchTargetFromUrl(value: string): Pick<TargetValues, "targetType" | "source" | "sourceKey"> | "unsupported" | null {
  const text = value.trim();
  if (!/^https?:\/\//i.test(text)) return null;
  const target = describeDownloadTarget(text);
  const known = URL_TARGETS[target.kind];
  return known ? { ...known, sourceKey: target.id } : "unsupported";
}

export function AddWatchTargetModal({ opened, group, onClose, onAdd }: {
  opened: boolean;
  /** 開いている監視グループ。追加した対象をここにも入れる。 */
  group: WatchGroup | null;
  onClose: () => void;
  onAdd: (values: TargetValues) => Promise<unknown>;
}) {
  return (
    <Modal opened={opened} onClose={onClose} title="監視対象を追加">
      {opened && <AddWatchTargetForm group={group} onClose={onClose} onAdd={onAdd} />}
    </Modal>
  );
}

function AddWatchTargetForm({ group, onClose, onAdd }: { group: WatchGroup | null; onClose: () => void; onAdd: (values: TargetValues) => Promise<unknown> }) {
  const [pending, setPending] = useState(false);
  const form = useForm<TargetValues>({
    initialValues: { targetType: "author", source: "pixiv", sourceKey: "", displayName: "" },
    validate: {
      sourceKey: (value, { source }) => !value.trim() ? "URLかIDを入力してください"
        : watchTargetFromUrl(value) ? "作者かシリーズのURLを入力してください"
          : source === "pixiv" && !/^\d+$/.test(value.trim()) ? "pixivのIDは数字で入力してください"
            : !/^[\w-]+$/.test(value.trim()) ? "IDは半角の英数字で入力してください" : null,
    },
  });
  const changeKey = (value: string) => {
    const target = watchTargetFromUrl(value);
    if (target && target !== "unsupported") form.setValues(target);
    else form.setFieldValue("sourceKey", value);
  };
  const submit = async (values: TargetValues) => {
    setPending(true);
    const sourceKey = values.sourceKey.trim();
    try {
      await onAdd({ ...values, sourceKey, displayName: values.displayName.trim() || sourceKey });
      onClose();
    } catch (error) {
      // 入れた内容を残し、その場で直せるようにする。
      form.setFieldError("sourceKey", errorMessage(error));
    } finally {
      setPending(false);
    }
  };
  return (
    <form onSubmit={form.onSubmit((values) => void submit(values))}>
      <Stack gap="md">
        <TextInput label="URLかID" description="作者かシリーズのページのURLを貼り付けると、種類と取得元も入ります" placeholder="https://www.pixiv.net/users/…" data-autofocus {...form.getInputProps("sourceKey")} onChange={(event) => changeKey(event.currentTarget.value)} />
        <div className="update-choice"><Text size="sm" fw={500}>種類</Text><SegmentedControl aria-label="種類" data={[{ value: "author", label: "作者" }, { value: "series", label: "シリーズ" }]} {...form.getInputProps("targetType")} /></div>
        <Select label="取得元" data={sourceOptions} allowDeselect={false} {...form.getInputProps("source")} />
        <TextInput label="表示名" description="空のままなら、IDを名前にします" {...form.getInputProps("displayName")} />
        {group && <Text size="sm" c="dimmed">「{group.name}」にも入ります。</Text>}
        <ActionRow>
          <Button variant="default" disabled={pending} onClick={onClose}>キャンセル</Button>
          <Button type="submit" loading={pending}>追加</Button>
        </ActionRow>
      </Stack>
    </form>
  );
}
