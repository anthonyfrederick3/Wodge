import type { BoardEngine } from "@board-kit/contracts";
import { createJamEngine, createJamSession, createLiveDocument } from "@chat/engine-jam";
import type { JamDocument } from "@chat/engine-jam";
import { createMatrixAssetLibrary } from "./asset-library";
import { loadExcalidrawSurface } from "@chat/engine-jam";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

/**
 * The jam engine as Chat wires it: live documents over the relay, tickets from
 * the data layer, and the canvas fetched only when a board is opened.
 *
 * This file is the whole difference between the test engine and the real one —
 * everything else arrived through the ports. The ticket THUNK is
 * `boardSyncTicket(boardId)`, invoked fresh on every connection attempt
 * (reconnects included) because tickets are single-use and expire in seconds;
 * which platform's credential mints it is the data layer's business, which is
 * the entire reason minting lives there.
 */

export interface ChatJamEngineOptions {
  readonly layer: Pick<
    MatrixDataLayer,
    | "boardSyncTicket"
    | "boardSyncUrl"
    | "getGlobalAccountData"
    | "setGlobalAccountData"
    | "uploadMedia"
    | "resolveMedia"
    | "currentSession"
  >;
  /**
   * The relay's WebSocket origin, without a trailing slash. When absent, the
   * LAYER is asked (`boardSyncUrl`) — the desktop build's page origin is the
   * shell, so only its own process knows where the relay is — and a `null`
   * answer falls back to the same-origin `/jam-sync` path the deployment
   * reverse-proxies, matching the mint's default in `WebDataLayer`, with the
   * scheme derived from the page: a `ws://` default on an `https:` page would
   * be refused as mixed content.
   */
  readonly relayUrl?: string;
  /**
   * Whose engine this is. Bound into the asset library at creation so every
   * pointer write carries it — a save queued behind a slow upload must not
   * inherit whoever is signed in when it finally runs.
   */
  readonly userId: string;
}

const defaultRelayUrl = (): string => {
  // `location` is typed non-optional in the DOM lib but absent in a worker-less
  // Node context; read defensively through an untyped view rather than fighting
  // the lib's certainty.
  const where = (globalThis as { location?: { protocol: string; host: string } }).location;
  const secure = where?.protocol === "https:";
  return `${secure ? "wss" : "ws"}://${where?.host ?? "localhost"}/jam-sync`;
};

/**
 * A configured origin may arrive in http(s) form — an environment variable
 * written by an operator thinking of the relay's HTTP surface. The socket
 * scheme is derivable, so derive it rather than making the distinction one
 * more thing a deployment can get wrong.
 */
const asSocketUrl = (url: string): string =>
  url
    .replace(/^http:/, "ws:")
    .replace(/^https:/, "wss:")
    .replace(/\/+$/, "");

/** What opening a live document needs — the ticket mint and the relay origin. */
export interface ChatJamConnectOptions {
  readonly layer: Pick<MatrixDataLayer, "boardSyncTicket" | "boardSyncUrl">;
  /** @see ChatJamEngineOptions.relayUrl */
  readonly relayUrl?: string;
}

/**
 * The live-document `connect`, extracted so the mounted engine and the
 * headless ceremony ops (`createJamDocumentOps` in the ceremony wiring) share
 * ONE implementation. A second copy would be a second place for the ticket
 * and relay-resolution rules to drift — a reveal writing through a divergent
 * path could reach a different relay than the canvas it is revealing onto.
 */
export const createChatJamConnect = (
  options: ChatJamConnectOptions,
): ((boardId: string) => JamDocument) => {
  // Resolved per connection attempt, like the ticket: the layer call is cheap
  // (an env read behind a command, or a constant) and a captured answer could
  // never follow a corrected one.
  const relayUrl = async (): Promise<string> => {
    const configured = options.relayUrl ?? (await options.layer.boardSyncUrl());
    return asSocketUrl(configured ?? defaultRelayUrl());
  };
  return (boardId) =>
    createLiveDocument(
      createJamSession({
        url: relayUrl,
        boardId,
        // FRESH per attempt, never captured: a session that held one ticket
        // could open exactly one socket and then never recover.
        ticket: () => options.layer.boardSyncTicket(boardId),
      }),
    );
};

export const createChatJamEngine = (options: ChatJamEngineOptions): BoardEngine =>
  createJamEngine({
    connect: createChatJamConnect(options),
    // The chunk nobody pays for until they open a board — the startup-bundle
    // gate in CI is what keeps this true.
    surface: loadExcalidrawSurface,
    // The user's imported shape packs, following the ACCOUNT: media for the
    // payload, account data for the pointer. Opaque to the engine. A fresh
    // adapter per session: its merge basis is per-open bookkeeping, and a
    // shared one lets an unmount flush and the next board's load corrupt
    // each other's view of the store.
    library: () => createMatrixAssetLibrary(options.layer, options.userId),
    // The REAL capture: Excalidraw's own renderer, loaded on demand from the
    // browser-only entry so the startup bundle stays clean. Without this the
    // pipeline recorded the headless wireframe placeholder — live testing
    // read it as "capture does nothing".
    thumbnail: async (elements) => {
      const { renderSceneThumbnail } = await import("@chat/engine-jam/export");
      return renderSceneThumbnail(elements);
    },
  });
