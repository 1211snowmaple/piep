import { Component, useState, type ErrorInfo, type ReactNode } from "react";
import { Button, Center, Group } from "@mantine/core";
import { EmptyState } from "@/components/AsyncState";
import { Icons, IconSize } from "@/lib/icons";
import { APP_VERSION } from "@/lib/version";

interface State { error: Error | null; where: string }

/** 描けなくなった画面の代わりに出す。枠（サイドバーと上の帯）は残るので、ほかの画面へは移れる。 */
export class AppErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null, where: "" };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Uncaught piep UI error", error, info.componentStack);
    this.setState({ where: info.componentStack ?? "" });
  }

  render() {
    const { error, where } = this.state;
    if (!error) return this.props.children;
    return <ScreenFailure report={`piep ${APP_VERSION}\n${window.location.hash}\n${error.stack ?? error.message}\n${where}`} />;
  }
}

function ScreenFailure({ report }: { report: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Center mih="70vh" p="xl" role="alert">
      <EmptyState
        bare
        tone="bad"
        icon={Icons.failure}
        title="画面を表示できませんでした"
        description="保存した作品は残っています。編集中でまだ保存していない内容は失われます。"
        action={<Group justify="center" gap="xs">
          <Button leftSection={<Icons.retry size={IconSize.menu} />} onClick={() => window.location.reload()}>再試行</Button>
          <Button variant="default" onClick={() => { window.location.hash = "#/"; window.location.reload(); }}>ホームに戻る</Button>
          <Button variant="default" leftSection={copied ? <Icons.confirm size={IconSize.menu} /> : <Icons.copy size={IconSize.menu} />} onClick={() => void navigator.clipboard.writeText(report).then(() => setCopied(true)).catch(() => undefined)}>{copied ? "コピーしました" : "記録をコピー"}</Button>
        </Group>}
      />
    </Center>
  );
}
