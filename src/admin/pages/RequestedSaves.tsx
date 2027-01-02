import { useState } from "react";
import { Button, Skeleton } from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { saveState, targetName } from "@shared/saveState";
import { MoreLink } from "@shared/ui/MoreLink";
import { ProviderGlyph } from "@shared/ui/ProviderMark";
import { DangerButton } from "@/components/DangerButton";
import { SettingsGroup } from "@/features/settings/SettingsParts";
import { dayTime, formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { getProvider } from "@/lib/providers";
import { adminApi, type AdminSave } from "../api";
import { useEntryState } from "../keepPlace";
import { LoadFailed, showFailure } from "../shared";

/** はじめに並べる数。全部は「すべて表示」で出す。 */
const SHOWN = 8;

const keyOf = ({ device, requestId }: AdminSave) => `${device}-${requestId}`;

/** 携帯から頼まれた保存の進み具合と結果。`usable` は、今使える接続のある取得元。 */
export function RequestedSaves({ usable }: { usable: string[] }) {
  const client = useQueryClient();
  const saves = useQuery({
    queryKey: ["saves"],
    queryFn: adminApi.saves,
    refetchInterval: (query) => query.state.data?.some((save) => saveState(save).active) ? 3_000 : 15_000,
  });
  const [all, setAll] = useEntryState<boolean>("allSaves", false);
  const [active, setActive] = useState<string | null>(null);
  const items = saves.data ?? [];
  const canRetry = (save: AdminSave) => saveState(save).retry && usable.includes(save.source);
  const failed = items.filter(canRetry);

  const perform = async (name: string, action: () => Promise<unknown>) => {
    setActive(name);
    try {
      await action();
    } catch (error) {
      showFailure(error);
    } finally {
      await client.invalidateQueries({ queryKey: ["saves"] }).catch(() => undefined);
      setActive(null);
    }
  };
  const retryAll = async () => { for (const save of failed) await adminApi.retrySave(save); };

  // まだ頼まれていなければ、空の枠で場所を取らない。
  if (saves.data?.length === 0) return null;
  return (
    <SettingsGroup title="携帯から頼まれた保存" bare action={failed.length > 1 ? <Button variant="default" loading={active === "all"} disabled={active !== null} onClick={() => void perform("all", retryAll)}>{`失敗した${formatNumber(failed.length)}件を再試行`}</Button> : undefined}>
      {saves.isPending ? <Skeleton height={160} radius="lg" /> : saves.isError && !saves.data ? <LoadFailed query={saves} /> : (
        <table className="adm-table" aria-label="携帯から頼まれた保存">
          <tbody>
            {(all ? items : items.slice(0, SHOWN)).map((save) => {
              const provider = getProvider(save.source);
              const state = saveState(save);
              const title = save.title ?? targetName(save);
              const tone = state.tone === "failed" ? "bad" : undefined;
              const from = `${save.deviceName ?? "登録を解除した携帯"}・${dayTime(save.updatedAt)}`;
              return (
                <tr key={keyOf(save)}>
                  <td>
                    <span className="adm-watch"><span role="img" aria-label={provider.label}><ProviderGlyph provider={provider.id} /></span><b>{title}</b></span>
                    <small>{from}</small>
                    <small data-only-narrow className={tone && "adm-bad"}>{state.text}</small>
                  </td>
                  <td className="adm-end" data-only-wide data-tone={tone}>{state.text}</td>
                  <td className="adm-act adm-act--text">
                    {canRetry(save) ? <Button variant="default" aria-label={`${title}を再試行`} loading={active === keyOf(save)} disabled={active !== null} onClick={() => void perform(keyOf(save), () => adminApi.retrySave(save))}>再試行</Button>
                      : save.status === "accepted" ? <DangerButton aria-label={`${title}の保存を中止`} loading={active === keyOf(save)} disabled={active !== null} onClick={() => void perform(keyOf(save), () => adminApi.withdrawSave(save))}>中止</DangerButton> : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {!all && items.length > SHOWN && <div className="adm-more"><MoreLink lead={<Icons.expand size={IconSize.inline} aria-hidden />} onClick={() => setAll(true)}>残り{formatNumber(items.length - SHOWN)}件も表示</MoreLink></div>}
    </SettingsGroup>
  );
}
