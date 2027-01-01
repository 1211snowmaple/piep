import { THEME_CHOICES } from "@shared/themeChoices";
import { useState } from "react";
import { Button, Checkbox, Kbd, SegmentedControl, Switch } from "@mantine/core";
import { optionalLibraryShelves, useLibrarySidebarVisibility } from "@/app/librarySidebarPreferences";
import { PAGE_SIZE_OPTIONS, PAGING_SCOPES, useDefaultPagingMode, usePageSize, useScopedPagingPreference, type PagingMode, type PagingPreference, type PagingScope } from "@/components/ListPager";
import { SettingRow } from "@/components/SettingRow";
import { applyDensity, isDense } from "@/lib/density";
import { Icons, IconSize } from "@/lib/icons";
import { VIEW_SCOPES, useDefaultViewMode, useScopedViewPreference, type ViewMode, type ViewPreference, type ViewScope } from "@/lib/viewMode";
import { SettingsFacts, SettingsGroup, SettingsHead } from "./SettingsParts";

type Scheme = "light" | "dark" | "auto";

const VIEW_OPTIONS = [{ value: "gallery", label: "カード" }, { value: "compact", label: "リスト" }];
const PAGING_OPTIONS = [{ value: "auto", label: "続けて表示" }, { value: "pages", label: "ページ番号" }];
const INHERIT = { value: "inherit", label: "共通の設定" };

const viewKey = (scope: ViewScope) => `piep.library-view.${scope}`;
const pagingKey = (scope: PagingScope) => `piep.paging-mode.${scope}`;

/** 一覧ごとに変えている数。 */
function countOverrides(): number {
  const changed = (key: string) => {
    try { return /gallery|compact|auto|pages/.test(window.localStorage.getItem(key) ?? ""); } catch { return false; }
  };
  return VIEW_SCOPES.filter(({ value }) => changed(viewKey(value))).length + PAGING_SCOPES.filter(({ value }) => changed(pagingKey(value))).length;
}

export function AppearanceSection({ colorScheme, setColorScheme, openLists }: { colorScheme: string; setColorScheme: (value: Scheme) => void; openLists: () => void }) {
  const [dense, setDense] = useState(isDense);
  const [pageSize, setPageSize] = usePageSize();
  const [visible, setVisible] = useLibrarySidebarVisibility();
  const [viewMode, setViewMode] = useDefaultViewMode();
  const [pagingMode, setPagingMode] = useDefaultPagingMode();
  // まとめて変えたら、一覧ごとの指定は消す。残すと「変えたのに変わらない一覧」ができ、押した人には
  // その理由が見えない。
  const [overrides, setOverrides] = useState(countOverrides);
  return <>
    <SettingsHead title="表示と操作" status="変更はすぐに反映されます" />
    <SettingsGroup title="画面" note="画面の動きは、OSの設定に合わせます">
      <SettingRow
        label="テーマ"
        description="「システム」はOSの設定に合わせます"
        control={<SegmentedControl aria-label="テーマ" value={colorScheme} onChange={(value) => setColorScheme(value as Scheme)} data={[...THEME_CHOICES]} />}
      />
      <SettingRow
        label="一覧の余白を狭くする"
        descriptionId="density-description"
        description="一画面に並ぶ作品が増えます"
        control={<Switch aria-label="一覧の余白を狭くする" aria-describedby="density-description" checked={dense} onChange={(event) => { setDense(event.currentTarget.checked); applyDensity(event.currentTarget.checked); }} />}
      />
      <SettingRow
        label="サイドバーに表示する項目"
        description="「すべて」はいつも表示します"
        control={<div className="settings-checks" role="group" aria-label="サイドバーに表示する項目">
          {optionalLibraryShelves.map(({ value, label }) => <Checkbox key={value} label={label} checked={visible[value]} onChange={(event) => setVisible(value, event.currentTarget.checked)} />)}
        </div>}
      />
    </SettingsGroup>
    <SettingsGroup title="一覧" note="見せ方と続きの読み込みを変えると、一覧ごとの設定は消えます">
      <SettingRow
        label="見せ方"
        control={<SegmentedControl aria-label="一覧の見せ方" value={viewMode} data={VIEW_OPTIONS} onChange={(value) => {
          setViewMode(value as ViewMode);
          VIEW_SCOPES.forEach((scope) => window.localStorage.removeItem(viewKey(scope.value)));
          setOverrides(countOverrides());
        }} />}
      />
      <SettingRow
        label="続きの読み込み"
        description="「続けて表示」は、下まで進むと続きを読み込みます"
        control={<SegmentedControl aria-label="続きの読み込み" value={pagingMode} data={PAGING_OPTIONS} onChange={(value) => {
          setPagingMode(value as PagingMode);
          PAGING_SCOPES.forEach((scope) => window.localStorage.removeItem(pagingKey(scope.value)));
          setOverrides(countOverrides());
        }} />}
      />
      <SettingRow
        label="1回に表示する作品数"
        control={<SegmentedControl aria-label="1回に表示する作品数" value={String(pageSize)} onChange={(value) => setPageSize(Number(value))} data={PAGE_SIZE_OPTIONS.map((size) => ({ value: String(size), label: String(size) }))} />}
      />
      <SettingRow
        label="一覧ごとの設定"
        description={overrides ? `${overrides}件を個別に変えています` : "作者の画面やコレクションだけ、別の見せ方にできます"}
        control={<Button variant="default" rightSection={<Icons.next size={IconSize.menu} />} onClick={openLists}>一覧ごとに決める</Button>}
      />
    </SettingsGroup>
    <SettingsGroup title="キーボード" bare>
      <SettingsFacts items={[
        { label: "検索・移動", value: <Kbd>Ctrl K</Kbd> },
        { label: "ライブラリを開く", value: <Kbd>Ctrl L</Kbd> },
        { label: "保存を開く", value: <Kbd>Ctrl Shift S</Kbd> },
        { label: "設定を開く", value: <Kbd>Ctrl ,</Kbd> },
        { label: "入力を残して画面を更新", value: <Kbd>F5</Kbd> },
        { label: "編集の下書きを保存", value: <Kbd>Ctrl S</Kbd> },
      ]} />
    </SettingsGroup>
  </>;
}

/**
 * 一覧ごとの見せ方と読み込み方。
 *
 * 一覧の性質は同じではない。コレクションの中は番号で飛びたいが、ライブラリは流し読みしたい、と
 * いった向き不向きがある。毎日触る物ではないので、共通の設定とは別の面に置く。
 */
export function ListOverridesSection({ back }: { back: () => void }) {
  return <>
    <SettingsHead
      title="一覧ごとの設定"
      status="決めていない一覧は、共通の設定に合わせます"
      actions={<Button variant="default" leftSection={<Icons.back size={IconSize.menu} />} onClick={back}>表示と操作に戻る</Button>}
    />
    <SettingsGroup title="見せ方">
      {VIEW_SCOPES.map((scope) => <ScopedViewRow key={scope.value} scope={scope} />)}
    </SettingsGroup>
    <SettingsGroup title="続きの読み込み" description="関連度順では、いつも続けて表示します。">
      {PAGING_SCOPES.map((scope) => <ScopedPagingRow key={scope.value} scope={scope} />)}
    </SettingsGroup>
  </>;
}

function ScopedViewRow({ scope }: { scope: { value: ViewScope; label: string } }) {
  const [preference, setPreference] = useScopedViewPreference(scope.value);
  return <SettingRow label={scope.label} control={<SegmentedControl aria-label={`${scope.label}の見せ方`} value={preference} onChange={(value) => setPreference(value as ViewPreference)} data={[INHERIT, ...VIEW_OPTIONS]} />} />;
}

function ScopedPagingRow({ scope }: { scope: { value: PagingScope; label: string } }) {
  const [preference, setPreference] = useScopedPagingPreference(scope.value);
  return <SettingRow label={scope.label} control={<SegmentedControl aria-label={`${scope.label}の続きの読み込み`} value={preference} onChange={(value) => setPreference(value as PagingPreference)} data={[INHERIT, ...PAGING_OPTIONS]} />} />;
}
