import type { ReactNode } from "react";
import { WorkRowFrame } from "./WorkCardFrame";

/** 作者・シリーズ・コレクションの一枚の中身。置き場所は骨組みと `shared/design/entity-card.css` が決める。 */
export interface EntityCardParts {
  /** 顔・表紙。 */
  face: ReactNode;
  name: ReactNode;
  provider?: ReactNode;
  /** シリーズの作者。 */
  author?: ReactNode;
  description?: ReactNode;
  /** 作品数・字数・日付。大事な順に渡す。 */
  facts: ReactNode;
  /** 未保存の数や連載中・完結の札。名前の段の右。 */
  marks?: ReactNode;
  /** 最近の作品の表紙。狭いカードでは隠れる。 */
  recent?: ReactNode;
  /** 右下の操作。 */
  action?: ReactNode;
  /** 低い一段にする。紹介と最近の表紙は出さない。 */
  row?: boolean;
  /** 選んでいる間。操作は場所だけ残して、押すことも読み上げることもできなくする。 */
  inert?: boolean;
}

const held = (inert?: boolean) => ({ inert: inert || undefined, "aria-hidden": inert || undefined });

export function EntityCardFrame({ face, name, provider, author, description, facts, marks, recent, action, row, inert }: EntityCardParts) {
  const locked = held(inert);
  return (
    <div className="entity-card__content" data-row={row || undefined}>
      {face}
      <div className="entity-card__main">
        <div className="entity-card__name">{name}{provider && <span className="entity-card__provider">{provider}</span>}</div>
        {author}
        {!row && description}
      </div>
      {marks && <div className="entity-card__marks">{marks}</div>}
      {!row && recent && <div className="entity-card__recent" aria-hidden="true">{recent}</div>}
      <div className="entity-card__foot">
        <div className="entity-card__facts">{facts}</div>
        {action && <div className="entity-card__actions" {...locked}>{action}</div>}
      </div>
    </div>
  );
}

/** 幅のある一覧の行。作品の行と同じ骨組みで、高さも列もそろう。 */
export function EntityRowFrame({ face, name, provider, author, description, facts, marks, action, inert }: EntityCardParts) {
  return <WorkRowFrame cover={face} title={name} author={author} provider={provider} series={marks && <span className="work-card__status">{marks}</span>} summary={description} facts={facts} actions={action && <div className="work-card__actions" {...held(inert)}>{action}</div>} />;
}
