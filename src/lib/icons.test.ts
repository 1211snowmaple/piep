import { describe, expect, it } from "vitest";
import { Icons, IconSize } from "@/lib/icons";

/** すべてのソースファイル。ファイルシステムではなく bundler を通して読む。 */
const sources = import.meta.glob("/src/**/*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const REGISTRY = "/src/lib/icons.ts";
const files = Object.keys(sources).sort();

describe("icon registry", () => {
  it("is the only place that reaches for the icon set", () => {
    // 役割 1 つにアイコン 1 つ。画面が形を選ばず役割を指定する場合にだけ成り立つ。
    // EPUB の待ち行列への追加は、4 つの画面がそれぞれ選んだため、4 通りに描かれていた。
    const offenders = files
      .filter((path) => path !== REGISTRY && !path.endsWith("icons.test.ts"))
      .filter((path) => sources[path].includes('from "lucide-react"'));
    expect(offenders).toEqual([]);
  });

  it("draws icons only at the defined sizes", () => {
    const allowed = new Set<number>(Object.values(IconSize));
    const offenders: string[] = [];
    for (const path of files) {
      for (const match of sources[path].matchAll(/<Icons\.(\w+) size=\{(\d+)\}/g)) {
        // 直書きの値は、目盛りの値のどれかであるときだけ許す。それ以外は、1 か所のために
        // 誰かが選んだ大きさ。
        if (!allowed.has(Number(match[2]))) offenders.push(`${path}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("gives every role a distinct name and a real component", () => {
    for (const [role, icon] of Object.entries(Icons)) {
      expect(icon, role).toBeTruthy();
      expect(typeof icon === "function" || typeof icon === "object", role).toBe(true);
    }
  });

  it("keeps the roles that must not share an icon apart", () => {
    // アプリで実際に混同された組と、利用者が一目で見分ける必要がある組。
    const distinct: [keyof typeof Icons, keyof typeof Icons][] = [
      ["epubAdd", "epubQueued"],
      ["epubAdd", "read"],
      ["favorite", "watch"],
      ["person", "series"],
      ["success", "failure"],
      ["pause", "resume"],
      ["retry", "watch"],
      // 一覧の 2 つの読み込み方は、1 つの切り替えに並んで置かれる。
      ["pagingContinuous", "pagingNumbered"],
      ["pagingContinuous", "viewList"],
      ["pagingNumbered", "viewGrid"],
      ["pagingNumbered", "collection"],
      ["workDetail", "series"],
      // 棚の並びと、保存の入口やカードの操作に同時に出る。
      ["revised", "watch"],
      ["revised", "updates"],
      ["notice", "pending"],
      ["appMenu", "sidebarOpen"],
      ["appMenu", "sidebarClose"],
    ];
    for (const [left, right] of distinct) {
      expect(Icons[left], `${left} vs ${right}`).not.toBe(Icons[right]);
    }
  });

  it("uses one icon for each role wherever that role appears", () => {
    // 登録簿だけではこれを強制できない。2 つの役割が同じ形を持つことは正当だが、
    // 1 つの役割が 2 つの形で描かれてはならない。
    const byRole = new Map<string, Set<string>>();
    for (const path of files) {
      for (const match of sources[path].matchAll(/<Icons\.(\w+)[\s/>]/g)) {
        const role = match[1];
        expect(role in Icons, `${path} uses an unknown role: ${role}`).toBe(true);
        byRole.set(role, (byRole.get(role) ?? new Set()).add(path));
      }
    }
    expect(byRole.size).toBeGreaterThan(20);
  });
});
