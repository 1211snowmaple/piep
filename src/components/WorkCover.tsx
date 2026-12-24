import { useEffect, useMemo, useState } from "react";
import { Box, Image, Text } from "@mantine/core";
import { getProvider } from "@/lib/providers";
import { coverSigil, titleScale } from "@shared/coverSigil";
import type { ShelfEntry } from "@/types/library";

/** 表紙はパスではなく、そのまま読める URL（`coverUrl`）。無ければ印を描く。 */
type WorkCoverData = Pick<ShelfEntry, "source" | "sourceId" | "title" | "authorName"> &
  Partial<Pick<ShelfEntry, "coverUrl" | "personName" | "seriesTitle">>;

/**
 * 表紙のない作品も、2000 件の棚の中で見つけられるようにする。
 *
 * タイルは、どの作品にもある 2 つから描く。目が実際に読むタイトルと、小さな決定的な
 * 印になる識別子。印の形は作品から (同じタイルが繰り返さない)、色は作者から決まる
 * (同じ作者の作品がまとまって見える)。サムネイルの大きさでは文字が読めないので、
 * 印だけを描く。
 */
export function WorkCover({ work, variant = "card", className }: { work: WorkCoverData; variant?: "compact" | "card" | "detail"; className?: string }) {
  const cover = work.coverUrl ?? null;
  const [failed, setFailed] = useState(false);
  // 表紙そのものの縦横比。棚のタイルは揃っていないと読めないので使わないが、
  // 作品ページには揃える相手がいない。**表紙の形は表紙が決める。**
  const [ratio, setRatio] = useState<number | null>(null);
  const provider = getProvider(work.source);
  const sigil = useMemo(() => coverSigil(work), [work]);

  useEffect(() => {
    setFailed(false);
    setRatio(null);
  }, [cover]);

  return (
    <Box
      className={["work-cover", `work-cover--${variant}`, className].filter(Boolean).join(" ")}
      data-empty={!cover || failed || undefined}
      style={{ "--work-cover-accent": provider.color, ...(ratio ? { "--work-cover-ratio": ratio } : {}) }}
    >
      {cover && !failed ? (
        <Image
          src={cover}
          alt={`${work.title}の表紙`}
          className="work-cover__image"
          // 枠に合わせて切らない。`app.css` も `object-fit: contain` を指定して
          // いるが、Mantine の Image は自前の変数越しに `cover` を既定にする。
          // **どちらが後に来るかに寄りかからない。**
          fit="contain"
          loading={variant === "detail" ? "eager" : "lazy"}
          decoding="async"
          onLoad={(event) => {
            const image = event.currentTarget;
            if (image.naturalWidth > 0 && image.naturalHeight > 0) {
              setRatio(image.naturalWidth / image.naturalHeight);
            }
          }}
          onError={() => setFailed(true)}
        />
      ) : (
        <Box
          className="work-cover__empty"
          role="img"
          aria-label={`${work.title}（表紙なし）`}
          style={{ "--work-cover-hue": sigil.hue }}
        >
          <span className="work-cover__sigil" aria-hidden>
            {sigil.cells.map((filled, index) => <i key={index} data-on={filled || undefined} />)}
          </span>
          {/* 作者は 2 行目の文字ではなく色で表す。名前はタイルのすぐ横に出ている。 */}
          {variant !== "compact" && (
            <span className="work-cover__caption">
              {work.seriesTitle && <Text className="work-cover__empty-series line-clamp-1">{work.seriesTitle}</Text>}
              <Text className="work-cover__empty-title" data-scale={titleScale(work.title)}>{work.title}</Text>
            </span>
          )}
        </Box>
      )}
    </Box>
  );
}
