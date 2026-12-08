import { BoardThumbnail } from "@board-kit/boards";
import type { BoardSummary } from "@board-kit/contracts";
import { useMediaBlobUrl } from "../hooks/media/useMediaBlobUrl";

/**
 * A board thumbnail fetched through Chat's own media path.
 *
 * **Not a plain `<img src={httpUrl}>`.** Matrix media is authenticated, and this
 * app deliberately fetches it with the access token and `cache: "no-store"`,
 * handing out an in-memory object URL so nothing lands in the browser's disk
 * cache (IL-4: nothing at rest in the browser). Pointing an `<img>` at the raw
 * download URL would both fail for authenticated media and defeat that.
 *
 * board-kit still owns what the tile LOOKS like — dimensions, fallback,
 * accessible label — via `BoardThumbnail`. This component owns only the fetch,
 * which is the part that is Matrix's problem.
 */
export function MatrixBoardThumbnail({ board }: { board: BoardSummary }): React.JSX.Element {
  // Returns undefined while loading, on error, and when there is no uri — all
  // three render the same placeholder, which is right: a user cannot act
  // differently on them.
  const objectUrl = useMediaBlobUrl(board.thumbnailUri);
  return <BoardThumbnail boardTitle={board.title} src={objectUrl} />;
}
