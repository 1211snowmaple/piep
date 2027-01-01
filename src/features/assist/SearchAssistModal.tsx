import { useEffect, useRef, useState } from "react";
import { Badge, Button, Modal, Stack, Text, Textarea } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { ActionRow } from "@/components/ActionRow";
import { errorMessage } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { useAssist } from "@/features/assist/useAssist";
import { interpretSearch, type SearchIntent, type ToolTrace } from "@/services/assistApi";

/**
 * 「こういうのが読みたい」を意味検索に渡す。モデルが使える場合は
 * タグと検索文の条件への変換も選べる。
 *
 * 意味索引は全作ぶん出来ているのに、入口が語句検索しかなかった。曖昧な記憶
 * から棚を引く入口で、**検索そのものは piep がやる**。
 *
 * 翻訳した結果はそのまま絞り込みになるので、外れていれば見て分かる。
 */
export function SearchAssistModal({
  opened,
  onClose,
  onApply,
}: {
  opened: boolean;
  onClose: () => void;
  onApply: (intent: SearchIntent) => boolean | void;
}) {
  const { engine } = useAssist("search_interpretation");
  const [phrase, setPhrase] = useState("");
  const [intent, setIntent] = useState<SearchIntent | null>(null);
  const revision = useRef(0);

  useEffect(() => {
    if (!opened) {
      revision.current += 1;
      setIntent(null);
    }
  }, [opened]);

  const close = () => {
    revision.current += 1;
    setIntent(null);
    onClose();
  };

  const run = useMutation({
    mutationFn: (request: { phrase: string; revision: number }) => {
      if (!engine) return Promise.reject(new Error("AI機能の接続先が設定されていません"));
      return interpretSearch(engine, request.phrase);
    },
    onSuccess: (result, request) => {
      if (request.revision === revision.current) setIntent(result);
    },
    onError: (error, request) => {
      if (request.revision !== revision.current) return;
      setIntent(null);
      notifications.show({ color: "red", title: "検索条件に変換できません", message: errorMessage(error) });
    },
  });

  const empty = intent && intent.includeTags.length === 0 && intent.excludeTags.length === 0 && !intent.query;
  const usable = intent && !empty;

  const applyDirect = () => {
    const query = phrase.trim();
    if (!query) return;
    if (onApply({ includeTags: [], excludeTags: [], query, reading: "入力した文をそのまま探します" }) !== false) close();
  };

  return (
    <Modal opened={opened} onClose={close} title="文章で探す" size="lg">
      <Stack>
        <Textarea
          label="読みたい内容"
          description="覚えている範囲で書いてください。題名や本文の言葉を覚えているときは、ライブラリの検索欄のほうが向いています。"
          placeholder="旅先で出会った二人が、少しずつ仲良くなる話"
          value={phrase}
          onChange={(event) => { revision.current += 1; setPhrase(event.currentTarget.value); setIntent(null); }}
          autosize
          minRows={2}
          maxRows={5}
          maxLength={500}
          data-autofocus
        />

        {intent && (
          <section className="search-intent" aria-label="検索条件">
            <Text component="h3" fw={700}>検索条件</Text>
            {intent.reading && <Text size="sm" c="dimmed">{intent.reading}</Text>}
            {empty ? (
              <Text size="sm">ライブラリにあるタグには変換できませんでした。別の言い方で試してください。</Text>
            ) : (
              <dl className="search-intent__list">
                {intent.includeTags.length > 0 && <div><dt>タグ（{intent.includeTagMode === "or" ? "いずれか" : "すべて"}）</dt><dd>{intent.includeTags.map((tag) => <Badge key={tag} variant="light">{tag}</Badge>)}</dd></div>}
                {intent.excludeTags.length > 0 && <div><dt>除外するタグ</dt><dd>{intent.excludeTags.map((tag) => <Badge key={tag} variant="light" color="gray">{tag}</Badge>)}</dd></div>}
                {intent.query && <div><dt>意味検索に使う文</dt><dd>{intent.query}</dd></div>}
              </dl>
            )}
            {intent.consulted && intent.consulted.length > 0 && (
              <Text size="xs" c="dimmed">ライブラリで調べたこと: {intent.consulted.map(describeLookup).join("・")}</Text>
            )}
            <Text size="xs" c="dimmed">AIが作成しました。内容に誤りや抜けがある場合があります。</Text>
          </section>
        )}
        {!engine && <Text size="xs" c="dimmed">検索条件への変換は、設定の「AI機能」で接続先とモデルを設定すると使えます。</Text>}

        <ActionRow>
          <Button
            variant="default"
            leftSection={<Icons.optimize size={IconSize.action} />}
            loading={run.isPending}
            disabled={!engine || !phrase.trim()}
            onClick={() => run.mutate({ phrase: phrase.trim(), revision: revision.current })}
          >
            {intent ? "もう一度変換" : "検索条件に変換"}
          </Button>
          {/* 主のボタンは一つだけ。条件ができたら、文のままで探すほうが控えになる。 */}
          <Button variant={usable ? "default" : "filled"} leftSection={<Icons.search size={IconSize.action} />} disabled={!phrase.trim()} onClick={applyDirect}>意味検索で探す</Button>
          {usable && <Button onClick={() => { if (onApply(intent) !== false) close(); }}>この条件で探す</Button>}
        </ActionRow>
      </Stack>
    </Modal>
  );
}

/** モデルの道具の呼び出しを、何を調べたかの短い言葉にする。 */
export function describeLookup(trace: ToolTrace): string {
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(trace.arguments);
    if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
  } catch {
    // 切り詰められた引数は読めない。何を調べたかだけを示す。
  }
  const tags = (key: string) => (Array.isArray(args[key]) ? (args[key] as unknown[]).map(String) : []);
  const failed = trace.ok ? "" : "（失敗）";
  switch (trace.name) {
    case "find_tags":
      return `「${String(args.text ?? "")}」を含むタグ${failed}`;
    case "describe_tag":
      return `タグ「${String(args.tag ?? "")}」の使われ方${failed}`;
    case "count_works": {
      const joined = tags("includeTags").join(args.mode === "or" ? "／" : "＋");
      const excluded = tags("excludeTags");
      return `${joined || "条件なし"}${excluded.length ? `（${excluded.join("・")}を除く）` : ""}の件数${failed}`;
    }
    default:
      return `${trace.name}${failed}`;
  }
}
