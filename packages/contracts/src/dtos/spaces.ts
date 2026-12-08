/**
 * A space's own metadata. Spaces are organizational containers — they do not
 * hold a timeline themselves.
 */
export interface SpaceDTO {
  id: string;
  name: string;
  topic?: string;
  avatarUrl?: string;
  /** Raw `mxc://` avatar URI, for IL-4-clean blob display (fetch → object URL). */
  avatarMxc?: string;
  /** Total direct children (rooms + sub-spaces), not deep descendants. */
  childCount: number;
  /**
   * Whether the current user can manage this space — i.e. meets the space's
   * `m.space.child` power threshold (the exact rule, computed by the data layer,
   * not a raw level comparison). Drives manage affordances (the admin/IT console
   * toggle + which spaces it lists), kept consistent with the per-control gate.
   */
  canManage: boolean;
}

/**
 * Input for `createSpace`. Mirrors `CreateRoomInput`: `visibility` "private"
 * makes an invite-only space; "public" gives it an open join rule (and on a real
 * homeserver the space room may also be directory-listed + get a best-effort
 * hidden alias, like a public room — the InMemory dev layer skips both for
 * spaces). Either way the app does NOT surface spaces in the public-room "Join
 * room" search, so a public space isn't discoverable in-app until a dedicated
 * space-discovery affordance lands. `invite` lists user ids to invite at creation
 * (bare localparts are qualified) — the inprocessing path brings sub-org members
 * in here.
 */
/**
 * The name of the channel every new space starts with (its landing channel).
 * A fixed "general", not the space's own name: a channel named like its space
 * reads as a duplicate of the space. Home shows which space a channel is in.
 */
export const LANDING_CHANNEL_NAME = "general";

export interface CreateSpaceInput {
  name: string;
  visibility: "private" | "public";
  invite: string[];
}

/**
 * A reference to a child of a space — either a chat room or a nested space.
 * Used inside `SpaceTreeDTO.children`.
 */
export interface SpaceChildRefDTO {
  id: string;
  name: string;
  kind: "room" | "space";
  avatarUrl?: string;
  /** Whether the child is suggested for first-time joiners. */
  suggested: boolean;
}

/**
 * Resolved view of a Space and its immediate children, suitable for rendering
 * a sidebar tree level. Deeper navigation pages via further `getSpaceTree`
 * calls on sub-space ids.
 */
export interface SpaceTreeDTO {
  space: SpaceDTO;
  children: SpaceChildRefDTO[];
}

/**
 * A direct child of a space with enough metadata to render a discover/join row —
 * including for rooms the current user has *not* joined (resolved via the
 * homeserver's room-hierarchy API, so the name/topic/member-count are real, not
 * the bare room id). Powers the member-side "rooms you can join" view that
 * steers newcomers into a sub-org's suggested rooms.
 */
export interface SpaceRoomDTO {
  id: string;
  name: string;
  topic?: string;
  avatarUrl?: string;
  /**
   * Raw `mxc://` avatar URI, for IL-4-clean blob display (fetch → object URL via
   * MediaAvatar, no browser disk cache). Prefer this over `avatarUrl`, which is
   * an unauthenticated HTTPS URL that 401s on authenticated-media servers.
   */
  avatarMxc?: string;
  memberCount: number;
  /** Flagged suggested for first-time joiners (the `m.space.child` `suggested`). */
  suggested: boolean;
  /** Whether the current user has already joined this child. */
  joined: boolean;
  /** True when the child is itself a sub-space rather than a chat room. */
  isSpace: boolean;
}
