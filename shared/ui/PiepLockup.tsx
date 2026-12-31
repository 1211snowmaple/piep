import piepMark from "@shared/brand/mark.svg";
import "@shared/brand/lockup.css";

/**
 * ロゴの組は 1 つの SVG にせず、HTML でレイアウトする。
 *
 * SVG は固定の viewBox を宣言する必要があるが、文字の幅は実際に使われるフォントで変わる。
 * そのため箱の片側にいつも余白ができ、どう揃えてもレールの中で中心からずれて見えた。
 * ここで組めば、箱は中身とちょうど同じ幅になる。
 */
/** `size` は文字の大きさ。図と間隔はこれに合わせて決まる。 */
export function PiepLockup({ size = 26, className }: { size?: number; className?: string }) {
  return (
    <span className={["piep-lockup", className].filter(Boolean).join(" ")} style={{ "--lockup-size": `${size}px` } as React.CSSProperties} role="img" aria-label="piep">
      <img src={piepMark} alt="" className="piep-lockup__mark" />
      <span className="piep-lockup__word" aria-hidden>
        <span className="piep-lockup__pi">pi</span><span className="piep-lockup__ep">ep</span>
      </span>
    </span>
  );
}
