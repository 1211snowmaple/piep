import type { ReactNode } from "react";

/**
 * 設定の一行。名前と説明を左、操作を右に置く。
 *
 * 操作の種類（スイッチ・選択・入力）が違っても、触る場所は右端の同じ所に揃う。
 * 説明は操作の読み上げにも使うので、`id` を操作の `aria-describedby` に渡す。
 */
export function SettingRow({ label, description, descriptionId, control, children }: {
  label: ReactNode;
  description?: ReactNode;
  descriptionId?: string;
  control?: ReactNode;
  /** 行の下に広げて置く物。 */
  children?: ReactNode;
}) {
  return (
    <div className="setting-row">
      <div className="setting-row__main">
        <div className="setting-row__copy">
          <div className="setting-row__label">{label}</div>
          {description && <p id={descriptionId} className="setting-row__description">{description}</p>}
        </div>
        {control && <div className="setting-row__control">{control}</div>}
      </div>
      {children}
    </div>
  );
}

/** 設定の行をまとめる枠。 */
export function SettingRows({ children, label }: { children: ReactNode; label?: string }) {
  return <div className="setting-rows" role={label ? "group" : undefined} aria-label={label}>{children}</div>;
}
