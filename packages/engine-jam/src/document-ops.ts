import type {
  BoardApplyContext,
  BoardApplyResult,
  BoardDocumentOps,
  BoardOp,
  BoardOpResult,
  BoardReadContext,
  CapabilitySet,
} from "@board-kit/contracts";
import type { JamDocument, JamElement } from "./document.ts";
import { extractIndex } from "./index-extract.ts";

/**
 * `BoardDocumentOps` over the LIVE jam document — the headless write surface
 * the ceremony runner (and later the agent layer) applies through.
 *
 * The load-bearing decision: **the document itself is the idempotency
 * record.** Every created element's id derives deterministically from
 * `(boardId, idempotencyKey, op index)`, so replay detection is a presence
 * check against the scene — which the relay persists, reconciles across
 * clients, and keeps tombstones in. That is what lets the guarantee survive
 * everything a process-memory record cannot:
 *
 * - a RETRY from this client recomputes the same ids and finds them;
 * - a RECONNECT or RELOAD loses nothing, because nothing lived here;
 * - ANOTHER CLIENT retrying the same logical apply (same key, per the
 *   ceremony key derivation) computes the same ids against the same scene;
 * - a DELETED sticky stays detected: Excalidraw tombstones rather than
 *   removes, the relay's reconcile carries `isDeleted` elements like any
 *   others, and presence-including-tombstones means a replay never
 *   resurrects what a user deleted.
 *
 * Writes ride the SAME path as ordinary edits: a per-user ticketed session,
 * the session's own grant gate, the relay's reconcile-and-CAS apply, and a
 * `commit` that resolves only on the relay's ack — success here means the
 * relay acknowledged durable persistence, not that a local scene changed.
 */

export interface JamDocumentOpsDeps {
  /** Opens the board's document — the same connect the engine uses. */
  readonly connect: (boardId: string) => JamDocument;
  /** SHA-256 hex (sync), injected like the ceremony runner's. */
  readonly hash: (input: string) => string;
}

/**
 * Canonical encoding, matching agent-access-design's rule: keys sorted at
 * every depth, absent optionals omitted entirely, array order preserved, no
 * insignificant whitespace. The batch's content hash is only a guard if the
 * same logical batch always serialises to the same bytes.
 */
const canonical = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
};

/** The ops this engine accepts today. Preflight honesty, per agent-access §4.1. */
const SUPPORTED: readonly BoardOp["op"][] = ["add-sticky"];

/**
 * Fractional-index generation, matching the `fractional-indexing` charset
 * Excalidraw validates against — an index it rejects gets locally repaired
 * with a version bump, which is churn at best and a divergence source at
 * worst. Positive integer keys only: head `a`-`z` encodes the digit count
 * (`a` + n means n+1 digits follow... the head plus head-'a'+1 digits), and
 * digits are base62. Lexicographic order IS key order, which is the entire
 * trick.
 */
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const isBase62 = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    if (!BASE62.includes(value.charAt(i))) return false;
  }
  return true;
};

/**
 * The integer part's length, or null for a malformed head. Both halves of
 * the format are valid EXISTING keys: 'a'-'z' heads are positive, 'A'-'Z'
 * negative (positions before "a0", e.g. "Zz") — and ASCII orders uppercase
 * below lowercase, so lexicographic comparison stays correct across them.
 * GENERATION here stays in the positive range; validation must not.
 */
const integerLength = (key: string): number | null => {
  const head = key.charCodeAt(0);
  if (head >= 97 && head <= 122) return head - 97 + 2; // 'a'..'z'
  if (head >= 65 && head <= 90) return 90 - head + 2; // 'A'..'Z'
  return null;
};

/**
 * The next integer key after this one: increment the base62 digits, promoting
 * the head on overflow ("az" → "b00"). At the unreachable top of the keyspace
 * ("z" + all-z digits) fall into a FRACTION on that integer instead — still
 * greater, still in charset, and still deterministic.
 */
const incrementInteger = (integer: string): string => {
  const head = integer.charAt(0) || "a";
  const digits = integer.slice(1).split("");
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    const at = BASE62.indexOf(digits[i] ?? "0");
    if (at < BASE62.length - 1) {
      digits[i] = BASE62[at + 1] ?? "0";
      return head + digits.join("");
    }
    digits[i] = "0";
  }
  if (head < "z") {
    const promoted = String.fromCharCode(head.charCodeAt(0) + 1);
    return promoted + "0".repeat(digits.length + 1);
  }
  return integer + "V";
};

/**
 * `count` ascending keys, every one greater than `after` (a key, or null for
 * an empty scene). Derived from the integer PART of `after`: its fraction
 * digits only ever sort it below that integer's successor, so the first
 * increment already clears it.
 */
const keysAfter = (
  after: string | null,
  skip: number,
  count: number,
  fraction: string,
): readonly string[] => {
  // A NEGATIVE max (uppercase head) starts generation at the bottom of the
  // positive range instead: every positive key already exceeds it, and the
  // increment logic is written for positive heads only.
  let current =
    after !== null && isBase62(after) && integerLength(after) !== null && after.charAt(0) >= "a"
      ? after.slice(0, Math.min(integerLength(after) ?? 2, after.length))
      : "a0";
  const keys: string[] = [];
  for (let i = 0; i < skip + count; i += 1) {
    current = incrementInteger(current);
    // The BATCH's fraction rides every key: two different batches generated
    // from the same horizon would otherwise mint identical keys for
    // different elements, which Excalidraw treats as invalid and rewrites —
    // version churn defeating the stability the keys exist for. The
    // fraction is digest-derived, so racing clients with the SAME batch
    // still converge byte-identically, while different batches diverge.
    if (i >= skip) keys.push(current + fraction);
  }
  return keys;
};

/**
 * A short base62 fraction from the batch digest. Never ends in '0' — the
 * fractional-indexing format forbids a trailing smallest-digit, and hex
 * digests make it likely enough to matter.
 */
const fractionOf = (digest: string): string => {
  // Eight hex chars: 32 bits. Three was birthday-collision territory with
  // dozens of concurrent reveals; at 32 bits a same-horizon collision needs
  // ~2^16 simultaneous batches on one board, which is not a board.
  const raw = digest.slice(20, 28);
  return raw.endsWith("0") ? `${raw.slice(0, 7)}1` : raw;
};

/**
 * Where new keys must start: the greatest PLACED index, plus how many
 * UNPLACED elements the scene holds. Unplaced elements sort after every
 * placed one in the engine's ordering — but Excalidraw's next load repairs
 * them with sequential keys from the bottom of the keyspace, and additions
 * indexed merely "after the placed max" would then sit UNDER that repaired
 * legacy content. Skipping one key per unplaced element starts ours past
 * where the repair will land them, so the stickies stay on top before the
 * repair (among placed) and after it (above the repaired keys).
 */
/**
 * Structurally valid: charset, a positive head, and an integer part the key
 * is long enough to actually contain. "junk" is base62 but its head demands
 * an 11-char integer part — deriving a successor from it would mint another
 * invalid key, which Excalidraw's repair then rewrites, defeating the
 * stability the keys exist for.
 */
const isWellFormedIndex = (key: string): boolean => {
  if (!isBase62(key)) return false;
  const intLen = integerLength(key);
  if (intLen === null || key.length < intLen) return false;
  // A fraction may not end in the smallest digit — "a10" is not a key, and
  // treating it as placed would leave it for the canvas to repair later.
  if (key.slice(intLen).endsWith("0")) return false;
  // The absolute smallest integer is reserved by the format.
  return key !== `A${"0".repeat(26)}`;
};

const sceneIndexHorizon = (
  elements: readonly JamElement[],
): { max: string | null; unplaced: number } => {
  let max: string | null = null;
  let unplaced = 0;
  for (const element of elements) {
    const index = element.index;
    if (typeof index !== "string" || index === "" || !isWellFormedIndex(index)) {
      // Malformed counts as UNPLACED: the canvas's repair will re-key it
      // from the bottom of the keyspace like any unindexed element.
      unplaced += 1;
      continue;
    }
    if (max === null || index > max) max = index;
  }
  return { max, unplaced };
};

/** Excalidraw's sticky-note yellow, for ops that name no color. */
const STICKY_FILL = "#fff9b1";
const STICKY_W = 220;
const STICKY_H = 100;
const PAD = 10;

/**
 * Deterministic identity for the batch's creations.
 *
 * The digest covers the board AND the key: the same ceremony key on two
 * boards must not collide, and the ids must be recomputable by any client
 * holding the same inputs — that recomputability IS the durable record.
 */
const batchIds = (
  hash: (input: string) => string,
  digest: string,
  count: number,
  horizon: { max: string | null; unplaced: number },
): readonly {
  container: string;
  text: string;
  nonce: number;
  index: string;
  textIndex: string;
}[] => {
  // Two keys per op: the container's, then its bound text's, adjacent —
  // which is where Excalidraw keeps bound text itself.
  const keys = keysAfter(horizon.max, horizon.unplaced, count * 2, fractionOf(digest));
  return Array.from({ length: count }, (_, i) => {
    const index = keys[i * 2] ?? "a1";
    const textIndex = keys[i * 2 + 1] ?? "a2";
    return {
      container: `bkop-${digest.slice(0, 20)}-${String(i)}`,
      text: `bkop-${digest.slice(0, 20)}-${String(i)}-t`,
      // Deterministic — same scene, same bytes — and hashed OVER the index:
      // two clients racing the same batch over different scene states mint
      // different indices, and a nonce that ignored them would tie in the
      // reconciler's winner rule, leaving each side keeping its own copy.
      // Hashing the index in makes the nonces differ, and the lower-nonce
      // rule then picks the same winner on both sides.
      nonce: Number.parseInt(hash(`${digest}:${String(i)}:${index}`).slice(0, 8), 16),
      index,
      textIndex,
    };
  });
};

/**
 * A sticky is TWO Excalidraw elements: a rectangle container and a bound text
 * element pointing back at it. The index collapses the pair into one `sticky`
 * node keyed by the container — which is why `createdNodeIds` carries the
 * container id alone.
 */
const stickyElements = (
  op: Extract<BoardOp, { op: "add-sticky" }>,
  id: { container: string; text: string; nonce: number; index: string; textIndex: string },
  batchHash: string,
): readonly JamElement[] => [
  {
    id: id.container,
    type: "rectangle",
    // The batch's CONTENT HASH, carried as opaque element cargo the relay
    // already preserves: the durable record that lets a later apply tell a
    // faithful retry (hashes match — replay or complete the torn remainder)
    // from an idempotency key REUSED with a different batch (refuse before
    // results lie). Size alone missed a same-sized batch whose text or
    // positions changed — that "replay" would have returned node ids for
    // content the board does not hold.
    bkopBatch: batchHash,
    x: op.at.x,
    y: op.at.y,
    width: STICKY_W,
    height: STICKY_H,
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: op.color ?? STICKY_FILL,
    fillStyle: "solid",
    strokeWidth: 1,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: { type: 3 },
    seed: id.nonce,
    version: 1,
    versionNonce: id.nonce,
    isDeleted: false,
    boundElements: [{ id: id.text, type: "text" }],
    link: null,
    locked: false,
    // A PLACED index, deterministic, after everything the scene held: an
    // unplaced element's stacking is whatever order each client saw it in,
    // which is exactly the divergence fractional indices exist to prevent.
    index: id.index,
  },
  {
    id: id.text,
    type: "text",
    x: op.at.x + PAD,
    y: op.at.y + PAD,
    width: STICKY_W - 2 * PAD,
    height: STICKY_H - 2 * PAD,
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 1,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: id.nonce + 1,
    version: 1,
    versionNonce: id.nonce + 1,
    isDeleted: false,
    boundElements: null,
    link: null,
    locked: false,
    text: op.text,
    originalText: op.text,
    fontSize: 16,
    fontFamily: 1,
    textAlign: "center",
    verticalAlign: "middle",
    containerId: id.container,
    lineHeight: 1.25,
    autoResize: true,
    index: id.textIndex,
  },
];

/**
 * The document's OWN authority, read through the grant replay. `null` when
 * the document has no external authority — a local double — in which case
 * the caller's capability set stands alone, exactly as it does for the
 * mounted engine.
 */
const documentGrant = (doc: JamDocument): CapabilitySet | null => {
  let grant: CapabilitySet | null = null;
  const off = doc.onCapabilities?.((capabilities) => {
    grant = capabilities;
  });
  off?.();
  return grant;
};

export const createJamDocumentOps = (deps: JamDocumentOpsDeps): BoardDocumentOps => ({
  kind: "jam",
  supportedOps: SUPPORTED,

  read: async (boardId: string, ctx: BoardReadContext) => {
    if (!ctx.capabilities.has("view")) {
      throw new Error("read requires the view capability");
    }
    const doc = deps.connect(boardId);
    try {
      if (doc.ready !== undefined) await doc.ready;
      // No revision: the jam document merges per element (Excalidraw
      // version/versionNonce), so there is no document-wide token to hand
      // out, and inventing one would promise stale-write conflicts the
      // engine cannot detect.
      return { nodes: extractIndex(doc.elements()) };
    } finally {
      doc.close();
    }
  },

  apply: async (
    boardId: string,
    ops: readonly BoardOp[],
    ctx: BoardApplyContext,
  ): Promise<BoardApplyResult> => {
    // Rule 9 first, and BEFORE replay detection (rule 11): a caller whose
    // edit was revoked gets nothing from the write surface — including
    // confirmation of what an earlier apply created.
    if (!ctx.capabilities.has("edit")) {
      throw new Error("apply requires the edit capability");
    }
    // All-or-nothing starts at validation: one unsupported op fails the
    // whole batch before anything connects.
    // An empty batch applies nothing and is always FRESH — a deliberate,
    // narrow exemption from same-key replay. The record here IS the document
    // (see the module doc), and an empty batch leaves nothing in it to
    // detect a retry by; recording one would mean writing an invisible
    // marker element into the user's board. The flag exists so callers can
    // avoid re-running room-visible side effects for work a replay already
    // did — an empty batch HAS no such work, so both answers are
    // behaviorally identical and the cheap one wins.
    if (ops.length === 0) return { results: [], replayed: false };
    const stickies: Extract<BoardOp, { op: "add-sticky" }>[] = [];
    for (const op of ops) {
      if (op.op !== "add-sticky") {
        throw new Error(`unsupported op ${op.op}: this engine applies ${SUPPORTED.join(", ")}`);
      }
      // Finite or refused: JSON transport turns NaN and Infinity into null,
      // and the "successful" apply would have created a node the index —
      // and every reader after it — silently drops.
      if (!Number.isFinite(op.at.x) || !Number.isFinite(op.at.y)) {
        throw new Error(`add-sticky at (${String(op.at.x)}, ${String(op.at.y)}) is not placeable`);
      }
      stickies.push(op);
    }

    const doc = deps.connect(boardId);
    try {
      if (doc.ready !== undefined) await doc.ready;
      // The document's own authority gates the write like it gates the
      // canvas — checked before replay detection for the same rule-11
      // reason. The session-level gate (applyLocal refusing, the relay
      // rejecting) remains the backstop; this one answers with a reason.
      const grant = documentGrant(doc);
      if (grant !== null && !grant.has("edit")) {
        throw new Error("the document's authority does not grant edit");
      }

      const scene = doc.elements();
      const digest = deps.hash(`jam-apply\n${boardId}\n${ctx.idempotencyKey}`);
      const horizon = sceneIndexHorizon(scene);
      const ids = batchIds(deps.hash, digest, stickies.length, horizon);
      // Presence INCLUDES tombstones — `elements()` carries `isDeleted`
      // flags by the document contract, so a sticky the user deleted after
      // a reveal still counts as applied and is never resurrected.
      const present = new Set(scene.map((element) => element.id));
      // A key REUSED with a different batch would silently corrupt results:
      // a longer batch reads its tail as "missing" and writes it; a shorter
      // one returns truncated results as a replay; and a SAME-SIZED batch
      // with different text or positions would "replay" node ids for
      // content the board does not hold. Every batch element recorded the
      // canonical hash of the complete original batch — any drift is the
      // caller's key bug, refused before results can lie. Rule 4's "retry
      // returns the original result" presumes a faithful retry: the spec's
      // own key derivation binds key to payload, so a mismatch here is
      // outside the promise, not an exception to it.
      const batchHash = deps.hash(canonical(ops));
      const prior = scene
        .filter((element) => ids.some((id) => id.container === element.id))
        .map((element) => (element as { bkopBatch?: unknown }).bkopBatch)
        .find((recorded) => typeof recorded === "string");
      if (typeof prior === "string" && prior !== batchHash) {
        throw new Error(
          "idempotency key reused with a different batch: the recorded batch hash does not match",
        );
      }
      const missing = ids
        .map((id, i) => ({ id, op: stickies[i] }))
        .filter(({ id }) => !present.has(id.container));

      const results: readonly BoardOpResult[] = ids.map((id) => ({
        createdNodeIds: [id.container],
        updatedNodeIds: [],
      }));

      if (missing.length === 0) {
        // The whole batch is already in the document (live or tombstoned):
        // this is the retry the deterministic ids exist for. The "original
        // result" is recomputable, which is what makes the record durable
        // without storing one.
        return { results, replayed: true };
      }

      // A partially-present batch should be unreachable under the atomic
      // commit below; completing the missing ops converges it anyway, and a
      // convergent repair beats an error nobody can act on. `replayed` stays
      // false — this retry did work.
      const additions = missing.flatMap(({ id, op }) =>
        op === undefined ? [] : stickyElements(op, id, batchHash),
      );
      // Legacy unplaced elements are REINDEXED in this same commit, below
      // the new stickies — left alone, the canvas's own repair keys them
      // between their array neighbors, ABOVE the additions, differently per
      // client. But the repair must never contend with a PEER's real edit:
      // this scene read is stale by the time the commit lands, and a bumped
      // version could win a nonce tie against genuine changes. So the
      // reindexed copy keeps the SAME version with a nonce exactly one
      // below the original's — it beats the untouched original by the
      // lower-nonce rule and loses to every real edit, which bumps version.
      // An original whose nonce is already 0 has nothing safely below it
      // and is left alone (its key slot still consumed, so the stickies
      // stay above where its repair will land).
      const legacyKeys = keysAfter(horizon.max, 0, horizon.unplaced, fractionOf(digest));
      let nextLegacyKey = 0;
      const reindexed = new Map<string, JamElement>();
      for (const element of scene) {
        const index = element.index;
        if (typeof index === "string" && index !== "" && isWellFormedIndex(index)) continue;
        const key = legacyKeys[nextLegacyKey];
        nextLegacyKey += 1;
        if (key === undefined) break;
        const originalNonce =
          typeof element.versionNonce === "number" && Number.isFinite(element.versionNonce)
            ? element.versionNonce
            : 0;
        if (originalNonce <= 0) continue;
        reindexed.set(element.id, {
          ...element,
          index: key,
          versionNonce: originalNonce - 1,
        });
      }
      // ONE commit for the whole batch: one relay message, one
      // reconcile-and-CAS apply, resolved only on the relay's ack. The relay
      // merges by element id and version, so concurrent edits by peers
      // survive a commit built from this (possibly stale) scene read.
      //
      // Two clients racing the SAME key can both pass the presence check and
      // both report replayed:false. The document still ends with ONE copy of
      // every element — ids, nonces and indices are all digest-derived, so
      // the racing commits are byte-identical and the merge collapses them —
      // but the flag on one side under-reports. Arbitrating that needs an
      // atomic first-writer record the relay does not offer, and the flag's
      // consumers (suppressing re-animation of work the room already
      // watched) see the converged scene through onElements exactly once
      // regardless. Known, bounded, and stated here rather than papered
      // over with a record this design deliberately does not keep.
      await doc.commit([
        ...scene.map((element) => reindexed.get(element.id) ?? element),
        ...additions,
      ]);

      return { results, replayed: false };
    } finally {
      doc.close();
    }
  },
});
