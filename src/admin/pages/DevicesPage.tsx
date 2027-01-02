import { formatDateNumeric, formatDateTime, formatFreshness } from "@shared/format";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ActionIcon, Alert, Button, Group, Menu, Modal, Skeleton, Stack, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { useQueryClient } from "@tanstack/react-query";
import { QRCodeSVG } from "qrcode.react";
import { EmptyState } from "@/components/AsyncState";
import { DANGER_CONFIRM } from "@/components/DangerButton";
import { SettingsGroup } from "@/features/settings/SettingsParts";
import { Icons, IconSize } from "@/lib/icons";
import { adminApi, ApiFailure, failureMessage, type Device, type Pairing } from "../api";
import { CodeLine, copyText, PageHead, showFailure, useReauth, useStatus } from "../shared";

const PERMISSION_PLACE = "デスクトップ版の「設定 → サーバー」";

function PairingDialog({ title, note, after, pairing, qr, onClose }: { title: string; note: ReactNode; after?: string; pairing: Pairing | null; qr: boolean; onClose: () => void }) {
  const [expired, setExpired] = useState(false);
  // 押していたボタンは期限と一緒に消える。窓の外へ焦点が抜けないよう、残る操作へ移す。
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (expired) closeButton.current?.focus(); }, [expired]);
  useEffect(() => {
    setExpired(false);
    if (!pairing) return;
    const timer = window.setTimeout(() => setExpired(true), pairing.expiresInSeconds * 1000);
    return () => window.clearTimeout(timer);
  }, [pairing]);
  return (
    <Modal opened={pairing !== null} onClose={onClose} title={title} centered>
      {pairing && expired && (
        <Stack gap="md">
          <Text size="sm" role="alert">登録文字列の期限が切れました。閉じてから、もう一度表示してください。</Text>
          <Group justify="flex-end"><Button ref={closeButton} variant="default" onClick={onClose}>閉じる</Button></Group>
        </Stack>
      )}
      {pairing && !expired && (
        <Stack gap="md">
          <Text size="sm">{note}</Text>
          {qr && <div className="adm-qr"><QRCodeSVG value={pairing.payload} size={240} level="M" aria-label="登録用の QR コード" /></div>}
          <Button variant="default" mx="auto" leftSection={<Icons.copy size={IconSize.menu} />} onClick={() => void copyText(pairing.payload)}>登録文字列をコピー</Button>
          <Text size="sm" c="dimmed">{Math.round(pairing.expiresInSeconds / 60)}分間有効で、一度だけ使えます。ほかの人に見せないでください。{after}</Text>
        </Stack>
      )}
    </Modal>
  );
}

/** 棚を配っていないサーバーでは、許可を決めても読む物が無い。 */
function permission({ readsShelf, requestsSaves }: Device): string {
  if (readsShelf === undefined) return "配信なし";
  if (!readsShelf) return "許可なし";
  return requestsSaves ? "閲覧・保存" : "閲覧";
}

const seen = (device: Device) => device.lastSeenAt ? formatFreshness(device.lastSeenAt) : "まだ接続していません";
const added = (device: Device) => formatDateNumeric(device.createdAt);

export function DevicesPage() {
  const status = useStatus();
  const client = useQueryClient();
  const { confirmed } = useReauth();
  const [reader, setReader] = useState<Pairing | null>(null);
  const [admin, setAdmin] = useState<Pairing | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [needsAddress, setNeedsAddress] = useState(false);
  // 読み込み中は押せなくなり、焦点が外れる。窓を閉じたら戻す。
  const addButton = useRef<HTMLButtonElement>(null);
  const [adding, setAdding] = useState(false);
  // 追加できなかったら、無効の解けたボタンへ焦点を戻す。
  useEffect(() => { if (!adding && problem && document.activeElement === document.body) addButton.current?.focus(); }, [adding, problem]);
  const url = window.location.origin;
  const refresh = () => client.invalidateQueries({ queryKey: ["status"] });
  const addReader = async () => {
    setAdding(true);
    setProblem(null);
    try {
      setReader(await adminApi.addReader(url));
    } catch (error) {
      setProblem(failureMessage(error));
      setNeedsAddress(error instanceof ApiFailure && error.code === "invalid_request");
    } finally {
      setAdding(false);
    }
  };
  const replace = () => {
    modals.openConfirmModal({
      title: "別のPCに切り替えますか？",
      children: <Text size="sm">新しい登録文字列を表示します。別のPCのデスクトップ版に貼り付けると、今のPCは接続できなくなります。使わなければ、何も変わりません。</Text>,
      labels: { confirm: "登録文字列を表示", cancel: "キャンセル" },
      onConfirm: () => {
        setProblem(null);
        setNeedsAddress(false);
        void confirmed(() => adminApi.replaceAdmin(url)).then((pairing) => {
          if (pairing) setAdmin(pairing);
        }).catch((error) => {
          if (error instanceof ApiFailure && error.code === "invalid_request") {
            setProblem(failureMessage(error));
            setNeedsAddress(true);
          } else {
            showFailure(error);
          }
        });
      },
    });
  };
  const revoke = (device: Device) => {
    modals.openConfirmModal({
      title: `${device.name || "名前なし"}の登録を解除しますか？`,
      // 同じ名前の携帯が並ぶことがある。どれを解除するか、ここでも見分けられるようにする。
      children: <><Text size="sm" mb="xs">最終接続 {seen(device)}・登録 {formatDateTime(device.createdAt)}</Text><Text size="sm">この携帯からサーバーを使えなくなります。端末内の作品は残ります。もう一度使うには、登録し直してください。</Text></>,
      labels: { confirm: "登録を解除", cancel: "キャンセル" },
      confirmProps: DANGER_CONFIRM,
      onConfirm: () => {
        void adminApi.revokeDevice(device.id).then(refresh).catch(showFailure);
      },
    });
  };
  const devices = status.data?.devices;
  const readers = devices?.filter((device) => device.role === "reader") ?? [];
  const admins = devices?.filter((device) => device.role === "admin") ?? [];
  const add = <Button ref={addButton} leftSection={<Icons.add size={IconSize.action} />} loading={adding} disabled={!devices} onClick={() => void addReader()}>携帯を追加</Button>;
  return (
    <>
      <PageHead title="端末" status={devices ? `携帯 ${readers.length}台・デスクトップ版 ${admins.length}台` : "状態を確認しています"} actions={add} />
      {problem && <Alert color="red" variant="light" mt="md" withCloseButton closeButtonLabel="閉じる" onClose={() => setProblem(null)}>{problem}{needsAddress && <Group justify="flex-end" mt="xs"><Button size="xs" variant="default" component="a" href="#settings">設定を開く</Button></Group>}</Alert>}
      <SettingsGroup title="携帯" bare description={readers.length > 0 ? `閲覧と保存の許可は、${PERMISSION_PLACE}で変更できます。` : undefined}>
        {!devices ? <Skeleton height={120} radius="lg" /> : readers.length === 0 ? <EmptyState icon={Icons.phone} title="携帯はまだありません" description={<>「携帯を追加」を押し、携帯のアプリで<span className="adm-qr-words"> QR コードを読み取るか、</span>登録文字列を貼り付けます。</>} /> : (
          <table className="adm-table" aria-label="携帯">
            <thead><tr><th>名前</th><th data-only-wide>許可</th><th className="adm-end">最終接続</th><th className="adm-end" data-only-wide>登録日</th><th aria-label="操作" /></tr></thead>
            <tbody>
              {readers.map((device) => (
                <tr key={device.id}>
                  <td><b>{device.name || "名前なし"}</b><small data-only-narrow>{permission(device)}</small></td>
                  <td data-only-wide data-tone={device.readsShelf ? undefined : "dim"}>{permission(device)}</td>
                  <td className="adm-end">{seen(device)}</td>
                  <td className="adm-end" data-only-wide>{added(device)}</td>
                  <td className="adm-act">
                    <Menu position="bottom-end" width={200}>
                      <Menu.Target><ActionIcon size={36} variant="subtle" color="gray" aria-label={`${device.name || "名前なし"}の操作`}><Icons.more size={IconSize.menu} /></ActionIcon></Menu.Target>
                      <Menu.Dropdown><Menu.Item color="red" onClick={() => revoke(device)}>登録を解除</Menu.Item></Menu.Dropdown>
                    </Menu>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </SettingsGroup>
      <SettingsGroup title="デスクトップ版" bare description="ライブラリを変更できるPCは1台だけです。" action={admins.length > 0 ? <Button variant="default" onClick={replace}>別のPCに切り替える</Button> : undefined}>
        {!devices ? <Skeleton height={60} radius="lg" /> : admins.length === 0 ? <Stack gap={8} className="adm-none"><Text size="sm">まだ登録していません。サーバーのPCで次を実行し、表示された登録文字列をデスクトップ版の「設定 → サーバー」に貼り付けてください。</Text><CodeLine label="コマンドをコピー">{"piep-server admin-pair --data <置き場所>"}</CodeLine></Stack> : (
          <table className="adm-table" aria-label="デスクトップ版">
            <thead><tr><th>名前</th><th className="adm-end">最終接続</th><th className="adm-end" data-only-wide>登録日</th></tr></thead>
            <tbody>
              {admins.map((device) => (
                <tr key={device.id}><td><b>{device.name || "名前なし"}</b></td><td className="adm-end">{seen(device)}</td><td className="adm-end" data-only-wide>{added(device)}</td></tr>
              ))}
            </tbody>
          </table>
        )}
      </SettingsGroup>
      <PairingDialog title="携帯を追加" note={<>携帯のアプリで<span className="adm-qr-words"> QR コードを読み取るか、</span>登録文字列を貼り付けてください。</>} after={`登録した後、${PERMISSION_PLACE}で閲覧を許可すると、ライブラリを読めるようになります。`} pairing={reader} qr onClose={() => { setReader(null); addButton.current?.focus(); void refresh(); }} />
      <PairingDialog title="別のPCに切り替える" note="新しいPCのデスクトップ版で「設定 → サーバー」を開き、貼り付けてください。" pairing={admin} qr={false} onClose={() => { setAdmin(null); void refresh(); }} />
    </>
  );
}
