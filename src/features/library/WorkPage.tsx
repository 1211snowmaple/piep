import { useRouteParams } from "@/app/router";
import { ShelfWorkPage } from "@/features/library/ShelfWorkPage";
import { shelfRouteWorkId } from "@/services/shelfApi";
import { ErrorState } from "@/components/AsyncState";

export default function WorkPage() {
  const { workId } = useRouteParams("/works/:workId");
  const id = shelfRouteWorkId(workId);
  if (!id) return <div className="page"><ErrorState error="作品が見つかりません" /></div>;
  return <ShelfWorkPage key={id} workId={id} />;
}
