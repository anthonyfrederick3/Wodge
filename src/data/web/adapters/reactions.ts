import { EventStatus } from "matrix-js-sdk";
import type { ReactionDTO } from "@chat/contracts/dtos/timeline";

/** A single reaction event known to the cache. */
export interface CachedReaction {
  reactionId: string;
  sender: string;
  key: string;
  /** SENDING/QUEUED local echo — counted, but not yet server-acked. */
  pending: boolean;
}

/** A `{ key, count }` entry from a message's bundled `m.annotation` aggregation. */
export interface BundledAnnotation {
  key: string;
  count: number;
}

/**
 * Merge server bundled counts with locally-known reaction events.
 *
 * For keys in `coveredKeys` the cache is authoritative (entry complete, or has
 * live children for that key) so the local distinct-user count wins — this is
 * what makes redaction and failed echoes exact rather than max()-ing a stale
 * bundled snapshot. Keys only in the bundled chunk keep their bundled count
 * with empty user info until hydration covers them.
 */
export function aggregateReactions(
  bundled: BundledAnnotation[],
  cached: CachedReaction[],
  coveredKeys: Set<string>,
  myUserId: string | null,
): ReactionDTO[] {
  // Map preserves insertion order, so iterating it later yields first-seen
  // order; a stable sort then keeps that order for equal counts.
  const byKey = new Map<string, { count: number; userIds: string[]; reactedByMe: boolean }>();

  const ensure = (key: string) => {
    let entry = byKey.get(key);
    if (!entry) {
      entry = { count: 0, userIds: [], reactedByMe: false };
      byKey.set(key, entry);
    }
    return entry;
  };

  // 1. Seed from bundled server counts.
  for (const { key, count } of bundled) ensure(key).count = count;

  // 2. Overlay local children grouped by key (distinct users).
  const usersByKey = new Map<string, string[]>();
  for (const c of cached) {
    const users = usersByKey.get(c.key) ?? [];
    if (!users.includes(c.sender)) users.push(c.sender);
    usersByKey.set(c.key, users);
  }

  // 3. For covered keys, the cache wins.
  for (const key of coveredKeys) {
    const users = usersByKey.get(key) ?? [];
    const entry = ensure(key);
    entry.count = users.length;
    entry.userIds = users;
    entry.reactedByMe = myUserId !== null && users.includes(myUserId);
  }

  // 4. Emit count>0, sorted by count desc; the stable sort preserves the Map's
  // insertion (first-seen) order for equal counts.
  return [...byKey.entries()]
    .map(([emoji, entry]) => ({ emoji, ...entry }))
    .filter((dto) => dto.count > 0)
    .sort((a, b) => b.count - a.count);
}

interface CacheEntry {
  reactions: Map<string, CachedReaction>; // reactionId → reaction
  complete: boolean;
}

/**
 * A complete entry covers every key (a missing key resolves to count 0); an
 * incomplete entry covers only keys with at least one cached child. This Set
 * subclass answers `has()` accordingly so `aggregateReactions` needs no special
 * casing.
 */
class CoveredKeys extends Set<string> {
  private readonly complete: boolean;
  constructor(keys: Iterable<string>, complete: boolean) {
    super(keys);
    this.complete = complete;
  }
  override has(key: string): boolean {
    return this.complete || super.has(key);
  }
}

export interface ReactionCacheEntry {
  reactions: CachedReaction[];
  complete: boolean;
  coveredKeys: Set<string>;
}

/** Reaction events keyed by target message id. Owned by WebDataLayer. */
export class ReactionCache {
  private entries = new Map<string, CacheEntry>();
  private targetByReaction = new Map<string, string>();

  private ensure(targetId: string): CacheEntry {
    let entry = this.entries.get(targetId);
    if (!entry) {
      entry = { reactions: new Map(), complete: false };
      this.entries.set(targetId, entry);
    }
    return entry;
  }

  entry(targetId: string): ReactionCacheEntry {
    const entry = this.entries.get(targetId);
    if (!entry) {
      return { reactions: [], complete: false, coveredKeys: new CoveredKeys([], false) };
    }
    const reactions = [...entry.reactions.values()];
    return {
      reactions,
      complete: entry.complete,
      coveredKeys: new CoveredKeys(
        reactions.map((r) => r.key),
        entry.complete,
      ),
    };
  }

  seedReaction(targetId: string, reaction: CachedReaction): void {
    this.ensure(targetId).reactions.set(reaction.reactionId, reaction);
    this.targetByReaction.set(reaction.reactionId, targetId);
  }

  markComplete(targetId: string): void {
    this.ensure(targetId).complete = true;
  }

  /**
   * Session teardown: drop everything. Reaction state (who reacted to what) is
   * session-scoped like every other cache on the layer — it must not carry
   * into the next sign-in.
   */
  clear(): void {
    this.entries.clear();
    this.targetByReaction.clear();
  }

  removeReaction(reactionId: string): { targetId: string } | null {
    const targetId = this.targetByReaction.get(reactionId);
    if (targetId === undefined) return null;
    this.entries.get(targetId)?.reactions.delete(reactionId);
    this.targetByReaction.delete(reactionId);
    return { targetId };
  }

  rekey(oldReactionId: string, newReactionId: string): void {
    const targetId = this.targetByReaction.get(oldReactionId);
    if (targetId === undefined) return;
    const entry = this.entries.get(targetId);
    const reaction = entry?.reactions.get(oldReactionId);
    if (!entry || !reaction) return;
    entry.reactions.delete(oldReactionId);
    entry.reactions.set(newReactionId, { ...reaction, reactionId: newReactionId });
    this.targetByReaction.delete(oldReactionId);
    this.targetByReaction.set(newReactionId, targetId);
  }

  setPending(reactionId: string, pending: boolean): void {
    const targetId = this.targetByReaction.get(reactionId);
    const reaction =
      targetId !== undefined ? this.entries.get(targetId)?.reactions.get(reactionId) : undefined;
    if (reaction) reaction.pending = pending;
  }
}

// Minimal structural views of the SDK objects these helpers touch, so the
// cache layer never imports concrete matrix-js-sdk event types.
interface AnnotatableEvent {
  getServerAggregatedRelation: (
    relType: string,
  ) => { chunk?: { type?: string; key?: string; count?: number }[] } | undefined;
}
interface ReactionEventView {
  getType: () => string;
  getId: () => string | undefined;
  getSender: () => string | undefined;
  isRedacted: () => boolean;
  status: EventStatus | null;
  getRelation: () => { rel_type?: string; event_id?: string; key?: string } | null;
}
interface RoomView {
  getUnfilteredTimelineSet: () => {
    getLiveTimeline: () => { getEvents: () => ReactionEventView[] };
  };
}

/** Read a message's bundled `m.annotation` reaction counts (server snapshot). */
export function bundledAnnotations(event: AnnotatableEvent): BundledAnnotation[] {
  const chunk = event.getServerAggregatedRelation("m.annotation")?.chunk ?? [];
  const out: BundledAnnotation[] = [];
  for (const item of chunk) {
    if (
      item.type === "m.reaction" &&
      typeof item.key === "string" &&
      typeof item.count === "number"
    ) {
      out.push({ key: item.key, count: item.count });
    }
  }
  return out;
}

/**
 * Map an SDK reaction event to a `CachedReaction` + its target id, or `null`
 * for non-reactions, redacted reactions, and failed (`NOT_SENT`/`CANCELLED`)
 * local echoes (which must not count).
 */
export function reactionFromEvent(
  event: ReactionEventView,
): { targetId: string; reaction: CachedReaction } | null {
  if (event.getType() !== "m.reaction") return null;
  if (event.isRedacted()) return null;
  if (event.status === EventStatus.NOT_SENT || event.status === EventStatus.CANCELLED) return null;
  const relation = event.getRelation();
  const id = event.getId();
  const sender = event.getSender();
  if (relation?.rel_type !== "m.annotation") return null;
  if (!relation.event_id || typeof relation.key !== "string" || !id || !sender) return null;
  const pending =
    event.status === EventStatus.SENDING ||
    event.status === EventStatus.QUEUED ||
    event.status === EventStatus.ENCRYPTING;
  return {
    targetId: relation.event_id,
    reaction: { reactionId: id, sender, key: relation.key, pending },
  };
}

/** Map every loaded reaction in a room's live timeline to cache entries. */
export function loadedReactionsForRoom(
  room: RoomView,
): { targetId: string; reaction: CachedReaction }[] {
  const out: { targetId: string; reaction: CachedReaction }[] = [];
  for (const event of room.getUnfilteredTimelineSet().getLiveTimeline().getEvents()) {
    const mapped = reactionFromEvent(event);
    if (mapped) out.push(mapped);
  }
  return out;
}
