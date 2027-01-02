import { externalBrand } from "../brand/links";
import "../design/profile-links.css";
import { profileLinkValue } from "../profileLinks";
import { ExternalServiceMark } from "./ExternalServiceMark";

/**
 * 作者のほかのサイトへのリンク。紹介文が「下のリンク」と書いている物なので、紹介文のすぐ下に置く。
 * 取得元を開く操作（見出しの右上）とは混ぜない。
 */
export function ProfileLinks({ urls, onOpen }: { urls: string[]; onOpen: (url: string) => void }) {
  if (!urls.length) return null;
  return <div className="profile-links" role="group" aria-label="リンク">
    {urls.map((url) => <button key={url} type="button" className="profile-link" title={url} aria-label={`${externalBrand(url).label} ${profileLinkValue(url)}をブラウザで開く`} onClick={() => onOpen(url)}>
      <ExternalServiceMark url={url} arrow={false} />
      <span className="profile-link__value">{profileLinkValue(url)}</span>
    </button>)}
  </div>;
}
