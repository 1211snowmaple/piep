import { expect, it } from "vitest";
import type { PcReadingOrder, PcWork } from "./pcApi";
import { neighborWorks } from "./readingOrder";

const work = (id: string) => ({ id, title: id }) as PcWork;
const order = (patch: Partial<PcReadingOrder>): PcReadingOrder => ({ title: "連載", position: 2, total: 3, previous: null, next: null, ...patch });

it("前後の作品に、並びの名前とその作品の位置を添える", () => {
  const orders = [order({ previous: work("一話"), next: work("三話") })];
  expect(neighborWorks(orders, "next")).toEqual([{ work: work("三話"), label: "次の話", place: "連載 3 / 3" }]);
  expect(neighborWorks(orders, "previous")).toEqual([{ work: work("一話"), label: "前の話", place: "連載 1 / 3" }]);
});

it("二つの並びで同じ作品になったら一度だけ、違えば両方出す", () => {
  const orders = [order({ next: work("三話") }), order({ title: "まとめ", next: work("三話") }), order({ title: "別の順", next: work("外伝") })];
  expect(neighborWorks(orders, "next").map(({ work: { id }, place }) => [id, place])).toEqual([["三話", "連載 3 / 3"], ["外伝", "別の順 3 / 3"]]);
});

it("並びの端では何も出さない", () => {
  expect(neighborWorks([order({ position: 3, previous: work("二話") })], "next")).toEqual([]);
});
