import { useEffect, useRef, useState } from "react";
import {
  Autocomplete,
  Badge,
  Button,
  Code,
  NumberInput,
  Radio,
  Switch,
  TextInput,
  Textarea,
  type OptionsFilter,
} from "@mantine/core";
import { SettingRow, SettingRows } from "@/components/SettingRow";
import { SettingsGroup, SettingsHead, SettingsSaveBar, useUnsavedSettings } from "./SettingsParts";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorMessage, formatBytes, formatDuration, formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import {
  DEFAULT_ASSIST_SETTINGS,
  ASSIST_FEATURES,
  assistTarget,
  discoverAssistEngines,
  getAssistRuntimeProfile,
  isLocalAssistUrl,
  loadAssistSettings,
  normalizeAssistBaseUrl,
  saveAssistSettings,
  toEngine,
  tryAssistEngine,
  ASSIST_URL_PROBLEM, validateAssistSettings,
  type AssistSettings,
  type AssistFeatureId,
  type DiscoveredEngine,
  type TrialResult,
} from "@/services/assistApi";
import { getSearchIndexStatus } from "@/services/dbApi";
import { getIpc } from "@/services/ipc";
import { setSemanticSearchEnabled, startSearchRebuildIndex } from "@/services/searchApi";

/**
 * 機能ごとに、実際に何を送るか。設定画面の「送る項目」はこの表から出す。
 *
 * 以前は機能の名前から大まかに決めており、あらすじ・前回のあらすじ・校正
 * にも、効かない「題名」「タグ」のスイッチが出ていた。
 */
const FEATURE_SENDS: Record<AssistFeatureId, { summary: string; title: boolean; author: boolean; tags: boolean; excerpt: boolean }> = {
  search_interpretation: { summary: "入力した文章・タグの候補", title: false, author: false, tags: false, excerpt: false },
  work_synopsis: { summary: "本文・選んだ項目", title: true, author: true, tags: true, excerpt: false },
  work_tagging: { summary: "選んだ項目・タグの候補", title: true, author: true, tags: true, excerpt: true },
  author_style: { summary: "なし（この端末の中で集計します）", title: true, author: false, tags: true, excerpt: false },
  reader_recap: { summary: "前の話の本文・タイトル", title: true, author: false, tags: false, excerpt: false },
  collection_split: { summary: "選んだ項目", title: true, author: true, tags: true, excerpt: false },
  collection_naming: { summary: "選んだ項目", title: true, author: true, tags: true, excerpt: false },
  editor_proofread: { summary: "編集中の本文（約3,000字ずつ）", title: false, author: false, tags: false, excerpt: false },
};

/**
 * 手元の言語モデルに手伝ってもらうための設定。
 *
 * piep はモデルを同梱しない。**すでに動いているものを、こちらから探しに行く。**
 * 「OpenAI 互換のエンドポイント」を打たせない — 番号を覚えているのは piep の
 * 仕事であって、利用者の仕事ではない。
 *
 * 順番は「探す → 試す → 使う」。つながることと使えることは別なので、
 * 保存する前に**実際に何が返るのか**を見せる。
 */
export function AssistSection() {
  const runtime = !getIpc().isPreview;
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<AssistSettings>(DEFAULT_ASSIST_SETTINGS);
  const [semanticEnabled, setSemanticEnabled] = useState(false);
  const [found, setFound] = useState<DiscoveredEngine[] | null>(null);
  const [trial, setTrial] = useState<TrialResult | null>(null);
  // 機能ごとの設定を開いている間の id。書きかけは節の中に持つので、URL には載せない。
  const [openFeature, setOpenFeature] = useState<AssistFeatureId | null>(null);
  const returnTo = useRef<AssistFeatureId | null>(null);

  const settingsQuery = useQuery({ queryKey: ["naming-settings"], queryFn: loadAssistSettings });
  const semanticStatusQuery = useQuery({
    queryKey: ["search-index-status"],
    queryFn: getSearchIndexStatus,
  });
  useEffect(() => {
    if (settingsQuery.data) setDraft(settingsQuery.data);
  }, [settingsQuery.data]);
  useEffect(() => {
    if (semanticStatusQuery.data) {
      setSemanticEnabled(semanticStatusQuery.data.semanticEnabled);
    }
  }, [semanticStatusQuery.data]);

  const profileQuery = useQuery({
    queryKey: ["assist-runtime-profile", normalizeAssistBaseUrl(draft.baseUrl), draft.model.trim()],
    queryFn: () => getAssistRuntimeProfile(toEngine(draft)),
    enabled: runtime && isLocalAssistUrl(draft.baseUrl) && Boolean(assistTarget(draft)),
    retry: false,
    staleTime: 15_000,
  });

  const save = useMutation({
    mutationFn: async (next: AssistSettings) => {
      await saveAssistSettings(next);
      if (runtime) {
        // 意味検索の入り切りが**変わったときだけ**触る。
        //
        // 以前は保存のたびに再構築を頼んでいた。追加指示の一文を直して保存した
        // だけで索引の作り直しが始まり、棚の書き込み権を取り、処理状況に
        // 身に覚えのない行が並んでいた。
        const wasEnabled = semanticStatusQuery.data?.semanticEnabled;
        // 今の状態がまだ届いていないときは触らない。初期値の「切」で、使っている索引を消してしまう。
        if (wasEnabled !== undefined && semanticEnabled !== wasEnabled) {
          try {
            if (semanticEnabled) await startSearchRebuildIndex({ includeSemantic: true });
            else await setSemanticSearchEnabled(false);
          } catch (error) {
            return { semanticError: errorMessage(error) };
          }
        }
      }
      return { semanticError: null };
    },
    onSuccess: (result, next) => {
      queryClient.invalidateQueries({ queryKey: ["naming-settings"] });
      queryClient.invalidateQueries({ queryKey: ["search-index-status"] });
      if (result.semanticError) {
        notifications.show({
          color: "orange",
          title: "AI設定は保存しました",
          message: `意味検索の切り替えは完了していません: ${result.semanticError}`,
        });
        return;
      }
      notifications.show({
        color: "green",
        message: next.enabled ? "AI機能をオンにして保存しました" : "AI機能の設定を保存しました",
      });
    },
    onError: (error) => notifications.show({ color: "red", title: "保存できません", message: errorMessage(error) }),
  });

  const discover = useMutation({
    mutationFn: discoverAssistEngines,
    onSuccess: (engines) => {
      setFound(engines);
      setTrial(null);
      if (engines.length === 1 && engines[0].models.length > 0) {
        // 1つしか無いなら選ばせる意味が無い。そのまま入れる。
        setDraft((current) => ({
          ...current,
          baseUrl: engines[0].baseUrl,
          model: engines[0].models[0],
          remoteConsentUrl: null,
          verifiedTarget: null,
        }));
      }
    },
    onError: (error) => notifications.show({ color: "red", title: "モデルを探せません", message: errorMessage(error) }),
  });

  const runTrial = useMutation({
    mutationFn: async () => {
      const target = assistTarget(draft);
      if (!target) throw new Error("接続先とモデルを指定してください");
      // このボタンが確かめるのは共有のモデル。`toEngine` は通常、機能ごとの上書き (既定では
      // コレクションの命名) を適用するので、別のモデルが通って、共有の接続先が確認済みと
      // 誤って記録されうる。
      const engine = toEngine(draft);
      return {
        target,
        result: await tryAssistEngine({
          ...engine,
          model: draft.model.trim(),
          featureProfile: undefined,
        }),
      };
    },
    onSuccess: ({ target, result }) => {
      setTrial(result);
      setDraft((current) => assistTarget(current) === target ? { ...current, verifiedTarget: target } : current);
    },
    onError: (error) => {
      setTrial(null);
      notifications.show({ color: "red", title: "テストできません", message: errorMessage(error) });
    },
  });

  const verifyFeatureModel = useMutation({
    mutationFn: async (featureId: AssistFeatureId) => {
      const engine = toEngine(draft, featureId);
      const target = assistTarget({ baseUrl: engine.baseUrl, model: engine.model });
      if (!target) throw new Error("接続先とモデルを指定してください");
      // 接続の試しは構造化出力を確かめる。試す材料はライブラリのデータではなく組み込みの
      // 小さな命名の見本なので、実際の機能の profile はわざと省く。
      const result = await tryAssistEngine({ ...engine, featureProfile: undefined });
      return { featureId, target, result };
    },
    onSuccess: ({ featureId, target, result }) => {
      setDraft((current) => ({
        ...current,
        featureProfiles: {
          ...current.featureProfiles,
          [featureId]: { ...current.featureProfiles[featureId], verifiedTarget: target },
        },
      }));
      notifications.show({
        color: "green",
        message: `動作テストが終わりました（${formatDuration(Math.max(1, result.elapsedMs / 1000))}）。${ASSIST_FEATURES.find((feature) => feature.id === featureId)?.label ?? featureId}の答えそのものは、まだ確かめていません。`,
      });
    },
    onError: (error) => notifications.show({ color: "red", title: "このモデルをテストできません", message: errorMessage(error) }),
  });

  const normalizedUrl = normalizeAssistBaseUrl(draft.baseUrl);
  const local = isLocalAssistUrl(draft.baseUrl);
  const externalSecure = local || Boolean(normalizedUrl?.startsWith("https://"));
  const remoteAllowed = local || (normalizedUrl !== null && normalizeAssistBaseUrl(draft.remoteConsentUrl ?? "") === normalizedUrl);
  const urlProblem = draft.baseUrl.trim() && !normalizedUrl ? ASSIST_URL_PROBLEM : undefined;
  const ready = Boolean(normalizedUrl && draft.model.trim() && externalSecure && remoteAllowed);
  const verified = draft.verifiedTarget === assistTarget(draft);
  const saveProblem = validateAssistSettings(draft);
  const selected = found?.find((engine) => engine.baseUrl === draft.baseUrl);
  const models = selected?.models ?? (draft.model ? [draft.model] : []);
  const updateFeature = (featureId: AssistFeatureId, change: Partial<AssistSettings["featureProfiles"][AssistFeatureId]>) => {
    setDraft((current) => ({
      ...current,
      featureProfiles: {
        ...current.featureProfiles,
        [featureId]: { ...current.featureProfiles[featureId], ...change },
      },
    }));
  };

  // 保存していない変更があるか。機能ごとの設定は保存ボタンから離れた下の方に
  // あるので、直したまま画面を離れても気づけるよう、保存の帯で知らせる。
  const dirty = Boolean(settingsQuery.data)
    && (JSON.stringify(settingsQuery.data) !== JSON.stringify(draft)
      || (semanticStatusQuery.data ? semanticEnabled !== semanticStatusQuery.data.semanticEnabled : false));
  const enableBlocked = !draft.enabled && (!ready || !verified);
  useUnsavedSettings(dirty);

  const showFeature = (featureId: AssistFeatureId | null) => {
    returnTo.current = featureId ? null : openFeature;
    setOpenFeature(featureId);
    if (featureId) document.querySelector(".app-main")?.scrollTo?.({ top: 0 });
  };
  // 戻ったときは、押した機能の行へ返す。先頭からでは、続きの機能を探し直すことになる。
  useEffect(() => {
    if (openFeature || !returnTo.current) return;
    const button = document.getElementById(`assist-feature-${returnTo.current}`);
    returnTo.current = null;
    button?.scrollIntoView?.({ block: "center" });
    button?.focus({ preventScroll: true });
  }, [openFeature]);

  const discard = () => {
    if (settingsQuery.data) setDraft(settingsQuery.data);
    if (semanticStatusQuery.data) setSemanticEnabled(semanticStatusQuery.data.semanticEnabled);
    setTrial(null);
  };
  const changeTarget = (change: Partial<Pick<AssistSettings, "baseUrl" | "model">>) => {
    setDraft((current) => ({
      ...current,
      ...change,
      ...(change.baseUrl === undefined ? {} : { remoteConsentUrl: null }),
      verifiedTarget: null,
    }));
    setTrial(null);
  };
  const saveBar = <SettingsSaveBar
    dirty={dirty}
    problem={saveProblem}
    saving={save.isPending}
    disabled={!runtime}
    onDiscard={discard}
    onSave={() => save.mutate(draft)}
  />;

  const feature = ASSIST_FEATURES.find((item) => item.id === openFeature);
  if (feature) return <>
    <FeatureSettings
      feature={feature}
      draft={draft}
      runtime={runtime}
      testing={verifyFeatureModel.isPending && verifyFeatureModel.variables === feature.id}
      test={() => verifyFeatureModel.mutate(feature.id)}
      update={(change) => updateFeature(feature.id, change)}
      back={() => showFeature(null)}
    />
    {saveBar}
  </>;

  const active = settingsQuery.data;
  const activeLocal = active ? isLocalAssistUrl(active.baseUrl) : true;
  const head = active?.enabled && active.model
    ? { tone: "ok" as const, status: `${active.model}を使います`, sub: activeLocal ? "この端末の中で動いています" : "この端末の外へ送信します" }
    : { status: "AI機能はオフです", sub: "オフのままでも、保存・検索・読書はすべて使えます" };
  const profile = profileQuery.data;
  return <>
    <SettingsHead beta title="AI機能" {...head} />
    <p className="settings-lead">自分で動かしているモデルを使います。候補やあらすじは、ボタンを押したときだけ作ります。AI機能と意味検索はβ版で、内容に誤りや抜けがある場合があります。採用する前に、原文や根拠を確かめてください。</p>

    <SettingsGroup
      title="モデル"
      note="LM Studio・Ollama・llama.cpp などで動かしているモデルを探します"
      action={<Button variant="default" leftSection={<Icons.search size={IconSize.menu} />} loading={discover.isPending} disabled={!runtime} onClick={() => discover.mutate()}>モデルを探す</Button>}
    >
      {found !== null && found.length === 0 && <SettingRow
        label="動いているモデルが見つかりませんでした"
        description="piepにモデルは入っていません。次のどちらかでモデルを動かしてから、もう一度「モデルを探す」を押してください"
      >
        <ul className="settings-list">
          <li><b>LM Studio</b>：モデルを選んで「Local Server」を開始します。手順がいちばん少なく、初めての方に向いています</li>
          <li><b>Ollama</b>：インストールすると自動で動きます。<Code>ollama pull &lt;モデル名&gt;</Code>でモデルを入れます</li>
        </ul>
      </SettingRow>}
      {found && found.length > 0 && <Radio.Group
        aria-label="見つかった接続先"
        value={draft.baseUrl}
        onChange={(value) => changeTarget({ baseUrl: value, model: found.find((engine) => engine.baseUrl === value)?.models[0] ?? "" })}
      >
        {found.map((engine) => <div key={engine.baseUrl} className="setting-row setting-choice">
          <Radio
            value={engine.baseUrl}
            /* 相手が名乗ったときだけ言い切る。名乗らなければ、番号から推した名前だと書く。 */
            label={`${engine.label}${engine.identified ? "" : "（ポート番号からの推測）"}`}
            description={`${engine.models.slice(0, 2).join("、")}${engine.models.length > 2 ? ` ほか${formatNumber(engine.models.length - 2)}個` : ""}・${engine.baseUrl}`}
          />
        </div>)}
      </Radio.Group>}
      <SettingRow
        label="接続先"
        description="見つからない場所で動かしているときに入力します（OpenAI互換のURL。末尾は /v1）"
        control={<TextInput w={280} aria-label="接続先" value={draft.baseUrl} error={urlProblem} disabled={!runtime} placeholder="http://127.0.0.1:1234/v1" onChange={(event) => changeTarget({ baseUrl: event.currentTarget.value })} />}
      />
      <SettingRow
        label="使うモデル"
        description="候補に無いモデルは、接続先で使う名前（モデルID）をそのまま入力します"
        control={<Autocomplete w={280} aria-label="使うモデル" data={models} value={draft.model} disabled={!runtime} placeholder={models.length ? "モデルを選ぶ" : "モデルID"} filter={showAllModels} onChange={(value) => changeTarget({ model: value })} />}
      />
      {!local && normalizedUrl && <SettingRow
        label="この端末の外へ送信することを許可"
        descriptionId="assist-remote"
        description={<>タイトル・作者名・タグ・公式シリーズ名を、この接続先へ送ります。タグの補完では概要も、文章で探すときは入力した文章も送ります。{draft.allowBody && <b>あらすじ・前回のあらすじ・本文の校正では、本文も送ります。</b>}{!externalSecure && <b className="settings-error">この端末の外の接続先には、HTTPSが必要です。</b>}</>}
        control={<Switch
          aria-label="この端末の外へ送信することを許可"
          aria-describedby="assist-remote"
          checked={remoteAllowed}
          disabled={!runtime || !normalizedUrl || !externalSecure}
          onChange={(event) => { const allowed = event.currentTarget.checked; setDraft((current) => ({ ...current, remoteConsentUrl: allowed ? normalizedUrl : null })); }}
        />}
      />}
      <SettingRow
        label="動作テスト"
        description="ライブラリから同じタグの作品を数作送り、コレクションの名前を候補の中から選ばせます。答えと、かかった時間を確かめられます"
        control={<Button variant="default" loading={runTrial.isPending} disabled={!runtime || !ready} onClick={() => runTrial.mutate()}>テスト</Button>}
      >
        {runTrial.isPending && <p className="settings-list">答えを待っています。初めはモデルの読み込みで、十数秒かかることがあります。</p>}
        {trial && <TrialAnswer trial={trial} />}
      </SettingRow>
      {profile && <SettingRow
        label="一度に読める長さ"
        description={<>
          {profile.summaryChunkChars > 0
            ? `長い本文は約${formatNumber(profile.summaryChunkChars)}字ずつ、同時に${formatNumber(profile.concurrentRequests)}件まで送ります。接続先の設定は変えません`
            : <b className="settings-error">今の長さでは本文を要約できません。8K以上にして、モデルを読み込み直してください</b>}
          <span className="settings-range">{[
            `論理CPU ${formatNumber(profile.logicalCpuCores)}`,
            profile.availableMemoryBytes !== null && `空きメモリ ${formatBytes(profile.availableMemoryBytes)}`,
            profile.evalBatchSize !== null && `batch ${formatNumber(profile.evalBatchSize)}`,
            profile.flashAttention && "Flash Attention",
            profile.kvCacheOnGpu && "KVキャッシュはGPU",
          ].filter(Boolean).join("・")}</span>
        </>}
        control={profile.contextLength !== null && <span className="settings-value">{formatNumber(profile.contextLength)}トークン</span>}
      />}
    </SettingsGroup>

    <SettingsGroup title="使い方">
      <SettingRow
        label="AI機能を使う"
        descriptionId="assist-enabled"
        description={enableBlocked ? "モデルを選び、動作テストが終わるとオンにできます" : "オンにすると、各画面にAI機能のボタンが出ます"}
        control={<Switch aria-label="AI機能を使う" aria-describedby="assist-enabled" checked={draft.enabled} disabled={!runtime || enableBlocked} onChange={(event) => { const enabled = event.currentTarget.checked; setDraft((current) => ({ ...current, enabled })); }} />}
      />
      <SettingRow
        label="本文の送信を許可"
        descriptionId="assist-body"
        description="あらすじ・前回のあらすじ・本文の校正に使います。画像は送りません"
        control={<Switch aria-label="本文の送信を許可" aria-describedby="assist-body" checked={draft.allowBody} disabled={!runtime || !draft.enabled} onChange={(event) => { const allowBody = event.currentTarget.checked; setDraft((current) => ({ ...current, allowBody })); }} />}
      />
      <SettingRow
        label="意味検索を使う"
        descriptionId="assist-semantic"
        description="文章で探すとき、内容の近さでも候補を探します。「検索」の設定と同じ物で、オンにして保存すると検索データを作り直します"
        control={<Switch aria-label="意味検索を使う" aria-describedby="assist-semantic" checked={semanticEnabled} onChange={(event) => setSemanticEnabled(event.currentTarget.checked)} />}
      />
    </SettingsGroup>

    <SettingsGroup title="機能ごとの設定" description="使わない機能はオフにできます。モデル・追加の指示・送る項目も、機能ごとに変えられます。">
      {ASSIST_FEATURES.map((item) => {
        const itemProfile = draft.featureProfiles[item.id];
        return <SettingRow
          key={item.id}
          label={item.label}
          descriptionId={`assist-${item.id}`}
          description={<>{item.description}<span className="settings-range">送る内容：{FEATURE_SENDS[item.id].summary}</span></>}
          control={<>
            {itemProfile.model.trim() && <Badge variant="light" color="gray">別のモデル</Badge>}
            <Button id={`assist-feature-${item.id}`} variant="default" size="xs" aria-label={`${item.label}の設定`} onClick={() => showFeature(item.id)}>設定</Button>
            <Switch aria-label={`${item.label}を使う`} aria-describedby={`assist-${item.id}`} checked={itemProfile.enabled} onChange={(event) => updateFeature(item.id, { enabled: event.currentTarget.checked })} />
          </>}
        />;
      })}
    </SettingsGroup>

    <div className="settings-footnotes">
      <p>作者の題材メモは、モデルも通信も使いません。あらすじは、モデルが一度に読める長さに本文を区切って全部送り、区切りごとの内容を順にまとめます。長さが分からないときは約2,800字ずつ送ります。</p>
      <p>AIの候補を使うかどうかは、自分で選びます。候補から付けたタグは取得元のタグと分けて保存するので、後から外せます。</p>
    </div>
    {saveBar}
  </>;
}

/** 打った字で候補を絞らない。いま入っているモデル名で絞ると、ほかのモデルが一つも出ない。 */
const showAllModels: OptionsFilter = ({ options }) => options;

/**
 * 動作テストの答え。名前だけ見せても良し悪しは決められないので、何を送り、何から選ばせたのかを並べる。
 */
function TrialAnswer({ trial }: { trial: TrialResult }) {
  const titles = trial.sentTitles.filter((title) => title.trim());
  return <div className="settings-answer">
    <p className="settings-answer__head"><Icons.confirm size={IconSize.menu} />答えが返ってきました（{formatDuration(Math.max(1, trial.elapsedMs / 1000))}）</p>
    <dl>
      <dt>送った作品（{formatNumber(trial.sentTitles.length)}作）</dt>
      <dd>{titles.length ? titles.join("／") : "タイトルは送らない設定なので、タグだけを送りました"}</dd>
      <dt>名前の候補</dt>
      <dd>{trial.candidates.map((candidate) => <span key={candidate.name} className="settings-answer__candidate" data-chosen={candidate.name === trial.name || undefined}>
        <b>{candidate.name}</b><span>{candidate.subtitle}</span>
      </span>)}</dd>
    </dl>
    <p>モデルは<b>「{trial.name}」</b>を選びました。選んだ名前が送った作品に合わないことが続くときは、別のモデルも試してください。</p>
  </div>;
}

/** 機能一つ分の設定。一覧の中で開くと、ほかの機能の行が画面の外へ押し出される。 */
function FeatureSettings({ feature, draft, runtime, testing, test, update, back }: {
  feature: (typeof ASSIST_FEATURES)[number];
  draft: AssistSettings;
  runtime: boolean;
  testing: boolean;
  test: () => void;
  update: (change: Partial<AssistSettings["featureProfiles"][AssistFeatureId]>) => void;
  back: () => void;
}) {
  const profile = draft.featureProfiles[feature.id];
  const policy = profile.inputPolicy;
  const sends = FEATURE_SENDS[feature.id];
  const countOnly = feature.id === "author_style";
  const limitsWorks = ["author_style", "collection_split", "collection_naming"].includes(feature.id);
  const verified = profile.verifiedTarget === assistTarget({ baseUrl: draft.baseUrl, model: profile.model });
  const itemSwitch = (label: string, key: "includeTitle" | "includeAuthor" | "includeTags" | "includeExcerpt", fallback: boolean) => <SettingRow
    label={label}
    control={<Switch aria-label={label} checked={policy[key] ?? fallback} onChange={(event) => update({ inputPolicy: { ...policy, [key]: event.currentTarget.checked } })} />}
  />;
  return <>
    <SettingsHead title={feature.label} status={feature.description} actions={<Button variant="default" leftSection={<Icons.back size={IconSize.menu} />} onClick={back}>AI機能に戻る</Button>} />
    <div className="settings-group"><SettingRows>
      <SettingRow
        label="この機能を使う"
        control={<Switch aria-label={`${feature.label}を使う`} checked={profile.enabled} onChange={(event) => update({ enabled: event.currentTarget.checked })} />}
      />
    </SettingRows></div>
    {!countOnly && <SettingsGroup title="モデル">
      <SettingRow
        label="この機能で使うモデル"
        description={`空欄なら、共通のモデル${draft.model ? `（${draft.model}）` : ""}を使います`}
        control={<TextInput w={240} aria-label="この機能で使うモデル" placeholder={draft.model || "モデルID"} value={profile.model} onChange={(event) => update({ model: event.currentTarget.value, verifiedTarget: null })} />}
      />
      <SettingRow
        label="動作テスト"
        description={!profile.model.trim() ? "この機能だけのモデルを決めたときに使います" : verified ? "動作テストは終わりました。この機能の答えそのものは、まだ確かめていません" : "この機能だけのモデルは、動作テストの後に使えます"}
        control={<Button variant="default" loading={testing} disabled={!runtime || !profile.model.trim() || !normalizeAssistBaseUrl(draft.baseUrl)} onClick={test}>テスト</Button>}
      />
    </SettingsGroup>}
    {!countOnly && <SettingsGroup title="指示">
      <div className="setting-row"><Textarea
        label="追加の指示"
        description="重視してほしい点を書きます。パスワードなどの秘密は書かないでください。答えの形と安全のための条件は変わりません"
        value={profile.additionalInstructions}
        onChange={(event) => update({ additionalInstructions: event.currentTarget.value })}
        autosize
        minRows={2}
        maxRows={5}
        maxLength={2_000}
      /></div>
      {feature.id === "work_tagging" && <div className="setting-row"><Textarea
        label="タグの判定条件"
        description="「タグ名：条件」を1行に一つ書きます。似たタグの違いや、付けない場合を決めておけます。空欄なら、タグ名から判断します"
        placeholder="園芸：植物を育てたり手入れしたりする描写がある"
        value={profile.tagCriteria}
        onChange={(event) => update({ tagCriteria: event.currentTarget.value })}
        autosize
        minRows={2}
        maxRows={8}
        maxLength={12_000}
      /></div>}
    </SettingsGroup>}
    {(sends.title || sends.author || sends.tags || sends.excerpt) && <SettingsGroup title={countOnly ? "集計に使う項目" : "送る項目"}>
      {sends.title && itemSwitch("タイトル", "includeTitle", true)}
      {sends.author && itemSwitch("作者名", "includeAuthor", true)}
      {sends.tags && itemSwitch("タグ", "includeTags", true)}
      {sends.excerpt && itemSwitch("概要", "includeExcerpt", false)}
      {limitsWorks && <SettingRow
        label={countOnly ? "集計する作品数の上限" : "送る作品数の上限"}
        control={<NumberInput w={120} hideControls suffix="作品" aria-label={countOnly ? "集計する作品数の上限" : "送る作品数の上限"} min={1} max={1_000} value={policy.maxItems ?? 200} onChange={(value) => update({ inputPolicy: { ...policy, maxItems: Number(value) || 1 } })} />}
      />}
      {sends.tags && <SettingRow
        label={countOnly ? "1作品から集計するタグ数の上限" : "1作品から送るタグ数の上限"}
        control={<NumberInput w={120} hideControls suffix="個" aria-label={countOnly ? "1作品から集計するタグ数の上限" : "1作品から送るタグ数の上限"} min={1} max={100} value={policy.maxTagsPerItem ?? 30} onChange={(value) => update({ inputPolicy: { ...policy, maxTagsPerItem: Number(value) || 1 } })} />}
      />}
    </SettingsGroup>}
  </>;
}
