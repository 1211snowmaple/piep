import { formatDateNumeric, formatDateTime, formatFreshness } from "@shared/format";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ActionIcon, Alert, Button, Group, Menu, Modal, Skeleton, Stack, Switch, Text, TextInput } from "@mantine/core";
import { modals } from "@mantine/modals";
import { useQueryClient } from "@tanstack/react-query";
import { QRCodeSVG } from "qrcode.react";
import { EmptyState } from "@/components/AsyncState";
import { DANGER_CONFIRM } from "@/components/DangerButton";
import { SettingRow } from "@/components/SettingRow";
import { SettingsGroup } from "@/features/settings/SettingsParts";
import { Icons, IconSize } from "@/lib/icons";
import { adminApi, ApiFailure, failureMessage, type Device, type Pairing } from "../api";
import { CodeLine, copyText, PageHead, showFailure, useReauth, useStatus } from "../shared";

function PairingDialog({ title, note, pairing, paired, qr, onClose }: { title: string; note: ReactNode; pairing: Pairing | null; /** この窓を開いている間に登録できた携帯。 */ paired?: Device; qr: boolean; onClose: () => void }) {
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
      {pairing && paired && <PairedPhone device={paired} onClose={onClose} />}
      {pairing && !paired && expired && (
        <Stack gap="md">
          <Text size="sm" role="alert">登録文字列の期限が切れました。閉じてから、もう一度表示してください。</Text>
          <Group justify="flex-end"><Button ref={closeButton} variant="default" onClick={onClose}>閉じる</Button></Group>
        </Stack>
      )}
      {pairing && !paired && !expired && (
        <Stack gap="md">
          <Text size="sm">{note}</Text>
          {qr && <div className="adm-qr"><QRCodeSVG value={pairing.payload} size={240} level="M" aria-label="登録用の QR コード" /></div>}
          <Button variant="default" mx="auto" leftSection={<Icons.copy size={IconSize.menu} />} onClick={() => void copyText(pairing.payload)}>登録文字列をコピー</Button>
          <Text size="sm" c="dimmed">{Math.round(pairing.expiresInSeconds / 60)}分間有効で、一度だけ使えます。ほかの人に見せないでください。</Text>
        </Stack>
      )}
    </Modal>
  );
}

/** 許可を変える。棚を配っていないサーバーでは、決めても読む物が無いので出さない。 */
function usePermission(device: Device) {
  const client = useQueryClient();
  const [pending, setPending] = useState(false);
  const change = (send: () => Promise<void>) => {
    setPending(true);
    void send().catch(showFailure).then(() => client.invalidateQueries({ queryKey: ["status"] })).finally(() => setPending(false));
  };
  const name = device.name || "名前なし";
  return {
    read: <Switch aria-label={`${name}の閲覧を許可`} checked={device.readsShelf === true} disabled={pending} onChange={(event) => { const on = event.currentTarget.checked; change(() => adminApi.allowReading(device.id, on)); }} />,
    save: <Switch aria-label={`${name}の保存を許可`} checked={device.requestsSaves === true} disabled={pending || !device.readsShelf} onChange={(event) => { const on = event.currentTarget.checked; change(() => adminApi.allowSaves(device.id, on)); }} />,
  };
}

function PhoneRow({ device, onRename, onRevoke }: { device: Device; onRename: () => void; onRevoke: () => void }) {
  const { read, save } = usePermission(device);
  const name = device.name || "名前なし";
  return <tr>
    <td><b>{name}</b><small data-only-narrow>{seen(device)}</small></td>
    {device.readsShelf === undefined ? <td colSpan={2} data-tone="dim">配信なし</td> : <><td className="adm-switch">{read}</td><td className="adm-switch">{save}</td></>}
    <td className="adm-end" data-only-wide>{seen(device)}</td>
    <td className="adm-end" data-only-wide>{added(device)}</td>
    <td className="adm-act">
      <Menu position="bottom-end" width={200}>
        <Menu.Target><ActionIcon size={36} variant="subtle" color="gray" aria-label={`${name}の操作`}><Icons.more size={IconSize.menu} /></ActionIcon></Menu.Target>
        <Menu.Dropdown>
          <Menu.Item leftSection={<Icons.edit size={IconSize.menu} />} onClick={onRename}>名前を変更</Menu.Item>
          <Menu.Item color="red" leftSection={<Icons.delete size={IconSize.menu} />} onClick={onRevoke}>登録を解除</Menu.Item>
        </Menu.Dropdown>
      </Menu>
    </td>
  </tr>;
}

/** 登録できた携帯。続けて許可まで決められるようにし、閲覧できないまま閉じさせない。 */
function PairedPhone({ device, onClose }: { device: Device; onClose: () => void }) {
  const { read, save } = usePermission(device);
  return <Stack gap="md">
    <Text size="sm" role="status"><b>{device.name || "名前なし"}</b> を登録しました。{device.readsShelf !== undefined && "許可することを選んでください。"}</Text>
    {device.readsShelf !== undefined && <div>
      <SettingRow label="閲覧" description="ライブラリの作品を読めます" control={read} />
      <SettingRow label="保存" description="作品の保存と、新作の確認を頼めます" control={save} />
    </div>}
    <Group justify="flex-end"><Button onClick={onClose}>完了</Button></Group>
  </Stack>;
}

const MAX_NAME_CHARS = 64;

function RenameDialog({ device, onClose }: { device: Device | null; onClose: () => void }) {
  return <Modal opened={device !== null} onClose={onClose} title="名前を変更" centered>
    {device && <RenameForm device={device} onClose={onClose} />}
  </Modal>;
}

function RenameForm({ device, onClose }: { device: Device; onClose: () => void }) {
  const client = useQueryClient();
  const [name, setName] = useState(device.name);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async () => {
    setSaving(true);
    setProblem(null);
    try {
      await adminApi.renameDevice(device.id, name.trim());
      await client.invalidateQueries({ queryKey: ["status"] });
      onClose();
    } catch (error) {
      setProblem(failureMessage(error));
      setSaving(false);
    }
  };
  return <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
    <Stack gap="md">
      <TextInput label="名前" data-autofocus maxLength={MAX_NAME_CHARS} value={name} error={problem} onChange={(event) => setName(event.currentTarget.value)} />
      <Group justify="flex-end" gap="xs"><Button variant="default" onClick={onClose}>キャンセル</Button><Button type="submit" loading={saving} disabled={!name.trim() || name.trim() === device.name}>保存</Button></Group>
    </Stack>
  </form>;
}

const seen = (device: Device) => device.lastSeenAt ? formatFreshness(device.lastSeenAt) : "まだ接続していません";
const added = (device: Device) => formatDateNumeric(device.createdAt);

export function DevicesPage() {
  const status = useStatus();
  const client = useQueryClient();
  const { confirmed } = useReauth();
  const [reader, setReader] = useState<Pairing | null>(null);
  const [admin, setAdmin] = useState<Pairing | null>(null);
  const [renaming, setRenaming] = useState<Device | null>(null);
  // 登録を待っている間だけ、早めに確かめて、できたらその場で許可を決めてもらう。
  const [known, setKnown] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!reader) return;
    const timer = window.setInterval(() => void client.invalidateQueries({ queryKey: ["status"] }), 3_000);
    return () => window.clearInterval(timer);
  }, [reader, client]);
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
      setKnown(status.data?.devices.map((device) => device.id) ?? []);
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
      <SettingsGroup title="携帯" bare description={readers.length > 0 ? "閲覧はライブラリを読む許可、保存は作品の保存と新作の確認を頼む許可です。" : undefined}>
        {!devices ? <Skeleton height={120} radius="lg" /> : readers.length === 0 ? <EmptyState icon={Icons.phone} title="携帯はまだありません" description={<>「携帯を追加」を押し、携帯のアプリで<span className="adm-qr-words"> QR コードを読み取るか、</span>登録文字列を貼り付けます。</>} /> : (
          <table className="adm-table" aria-label="携帯">
            <thead><tr><th>名前</th><th className="adm-switch">閲覧</th><th className="adm-switch">保存</th><th className="adm-end" data-only-wide>最終接続</th><th className="adm-end" data-only-wide>登録日</th><th aria-label="操作" /></tr></thead>
            <tbody>{readers.map((device) => <PhoneRow key={device.id} device={device} onRename={() => setRenaming(device)} onRevoke={() => revoke(device)} />)}</tbody>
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
      <PairingDialog title="携帯を追加" note={<>携帯のアプリで<span className="adm-qr-words"> QR コードを読み取るか、</span>登録文字列を貼り付けてください。</>} pairing={reader} paired={readers.find((device) => !known.includes(device.id))} qr onClose={() => { setReader(null); addButton.current?.focus(); void refresh(); }} />
      <RenameDialog device={renaming} onClose={() => setRenaming(null)} />
      <PairingDialog title="別のPCに切り替える" note="新しいPCのデスクトップ版で「設定 → サーバー」を開き、貼り付けてください。" pairing={admin} qr={false} onClose={() => { setAdmin(null); void refresh(); }} />
    </>
  );
}
