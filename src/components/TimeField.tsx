import { useRef } from "react";
import { TextInput } from "@mantine/core";
import { Icons, IconSize } from "@/lib/icons";

/** 時刻の欄。時計は左に置き、欄のどこを押しても選べるようにする。 */
export function TimeField({ label, hideLabel = false, describedBy, value, disabled, onChange, onCommit }: { label: string; hideLabel?: boolean; describedBy?: string; value: string; disabled: boolean; onChange: (value: string) => void; onCommit?: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <TextInput
      ref={input}
      type="time"
      label={hideLabel ? undefined : label}
      aria-label={hideLabel ? label : undefined}
      aria-describedby={describedBy}
      w={118}
      className="time-field"
      leftSection={<Icons.pending size={IconSize.action} />}
      disabled={disabled}
      value={value}
      onChange={(event) => onChange(event.currentTarget.value)}
      onClick={() => {
        try {
          input.current?.showPicker();
        } catch {
          // 選ぶ窓を出せないブラウザでは、打って入れる。
        }
      }}
      onBlur={onCommit}
    />
  );
}
