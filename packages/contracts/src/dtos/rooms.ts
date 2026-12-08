/**
 * Per-room unread counts as surfaced by the homeserver via Sliding Sync.
 */
export interface UnreadDTO {
  /** Any unread message. */
  total: number;
  /** Highlights (mentions, keywords). */
  highlight: number;
  /** Items the homeserver classifies as notifying (mentions in non-muted rooms). */
  notification: number;
}

/**
 * A small denormalized preview of the room's last message, suitable for the
 * room-list row. Avoids paying for a full timeline fetch just to render a list.
 */
export interface MessagePreviewDTO {
  senderId: string;
  senderDisplayName: string;
  /** Plain text only — HTML preview is rendered in the timeline, not here. */
  body: string;
  ts: number;
}

/**
 * Whether and how a room is end-to-end encrypted. The UI uses this to choose
 * iconography and to fall back to placeholder bodies in search results when
 * keys are not available.
 */
export type EncryptionDTO = { kind: "off" } | { kind: "e2ee"; algorithm: string };

/**
 * Room-list shape returned by `listRooms`. Carries only the fields a list row
 * needs.
 */
export interface RoomDTO {
  id: string;
  name: string;
  topic?: string;
  avatarUrl?: string;
  /**
   * Raw `mxc://` avatar URI, for IL-4-clean blob display (fetch → object URL, no
   * browser disk cache). Prefer this over `avatarUrl` where present.
   */
  avatarMxc?: string;
  memberCount: number;
  lastMessage?: MessagePreviewDTO;
  unread: UnreadDTO;
  isDm: boolean;
  isSpace: boolean;
  /** Room visibility / join rule — drives the sidebar lock glyph. Independent of encryption. */
  joinRule: "public" | "invite" | "knock" | "restricted";
  encryption: EncryptionDTO;
  /** Power level of the current user in this room. */
  powerLevel: number;
  lastActivityTs: number;
}

/**
 * A room from the homeserver's public directory, as returned by
 * `searchPublicRooms`. Distinct from `RoomDTO` (a joined room) — these are
 * discovery results the user has not joined yet, so they carry only what the
 * results list needs. `alias`, when present, is an internal Matrix handle — UI
 * should display `name`, not the alias.
 */
export interface PublicRoomDTO {
  id: string;
  /** Display name — falls back to the room id, never the alias. */
  name: string;
  topic?: string;
  /** Canonical alias, when published — internal handle, not a display label. */
  alias?: string;
  memberCount: number;
  avatarUrl?: string;
}

/**
 * A pending invite the current user has received but not yet accepted, as
 * returned by `listInvites`. Distinct from `RoomDTO` (a joined room): an invited
 * room exposes only stripped state, so this carries just what the invite row
 * needs plus who sent it. Accept via `joinRoom(roomId)`; decline via
 * `leaveRoom(roomId)`.
 */
export interface RoomInviteDTO {
  roomId: string;
  /** Best-effort display name from the invite's stripped state; falls back to the id. */
  name: string;
  /** True when the invite was flagged `is_direct` (a DM invite) rather than a room invite. */
  isDm: boolean;
  /**
   * True when the invite is to a Space (`m.space`), not a chat room. Accepting a
   * space invite selects the space in the rail — it must NOT open as a RoomView
   * (a Space has no timeline). Best-effort from the invite's stripped state.
   */
  isSpace?: boolean;
  /** Who sent the invite, when resolvable from stripped state. */
  inviterId?: string;
  /** The inviter's display name, when the stripped state carries it. */
  inviterName?: string;
  avatarUrl?: string;
  /**
   * Raw `mxc://` avatar URI from the invite's stripped state, for IL-4-clean blob
   * display. Authenticated media can't load via a plain `<img src>` (no auth
   * header), so the invite UI fetches this as a blob — falling back to initials
   * if the homeserver won't serve prejoin media to an invitee.
   */
  avatarMxc?: string;
}

/**
 * Detail shape returned by `getRoom`. Adds extended state that the list row
 * does not need.
 */
export type RoomDetailDTO = RoomDTO & {
  canonicalAlias?: string;
  joinRule: "public" | "invite" | "knock" | "restricted";
  historyVisibility: "shared" | "joined" | "invited" | "world_readable";
  spaceIds: string[];
};

/**
 * Input for `createRoom`. `visibility` "private" creates an invite-only room;
 * "public" gives it an open join rule, requests a public-directory listing
 * (best-effort; homeservers may restrict the directory), and may create a
 * hidden unique alias when the name has a safe alias prefix (`PublicNew` →
 * `#PublicNew-<suffix>:server`). `invite` lists user ids invited at creation
 * (bare localparts are qualified to the home domain). MVP rooms are unencrypted
 * — E2EE lands in a later milestone.
 */
export interface CreateRoomInput {
  name: string;
  visibility: "private" | "public";
  invite: string[];
  /**
   * Create the room end-to-end encrypted (adds `m.room.encryption` at creation).
   * Irreversible per Matrix — encryption can be turned on but never off. Defaults
   * off, so unencrypted rooms keep server-side search + audit.
   */
  encrypted?: boolean;
}

/**
 * Partial update for `updateRoom`. Only the provided fields change. `visibility`
 * "public" sets an open join rule (and requests a best-effort directory
 * listing); "private" makes the room invite-only. All edits require sufficient
 * power level — the homeserver is the final authority.
 */
export interface RoomSettingsPatch {
  name?: string;
  topic?: string;
  visibility?: "private" | "public";
}

/**
 * Filter argument for `listRooms`. Implementations support arbitrary
 * combinations of these conditions; an empty filter returns all known rooms.
 */
export interface RoomFilter {
  /** Limit to rooms inside a given Space, or its descendants. */
  spaceId?: string;
  isDm?: boolean;
  hasUnread?: boolean;
  search?: string;
}

/**
 * One board's catalogue entry, stored as `us.teambespin.chat.board` room state
 * keyed by board id.
 *
 * Deliberately carries no pointer to the document. The engine's own service
 * resolves a `boardId` and authorises it; a member-writable state event naming
 * a payload location would let any member repoint a board at content they chose.
 */
export interface BoardEventContentDTO {
  readonly kind: "jam" | "design";
  readonly title: string;
  readonly lifecycle: "active" | "archived" | "deleted";
  readonly createdBy: string;
  readonly createdAt: number;
  /**
   * When this ENTRY last changed — a rename or a lifecycle change.
   *
   * A thumbnail write does NOT bump it: thumbnails live in their own state
   * event with their own `updatedAt`, precisely so a capture cannot rewrite the
   * entry. Bumping this from over there would mean reading and replacing the
   * entry after all, reintroducing the race the split exists to remove.
   */
  readonly updatedAt: number;
  /**
   * Why this board exists, when a SESSION owns it rather than a person.
   *
   * Absent on every ordinary board. A purpose-tagged record is excluded from
   * board listings and tile actions — the Activities surface derives its view
   * from sessions, and listing the object twice is how an archived retro
   * canvas decays into stale-board sprawl. The parser drops a purpose it does
   * not recognise (the whole tag, both fields), so an unknown future purpose
   * reads as an ordinary board instead of vanishing.
   */
  readonly purpose?: "retro";
  /**
   * The owning session, present exactly when `purpose` is. The board id is
   * DERIVED from this (`retro-<id>` inside the room scope), which is what
   * makes provisioning a retryable projection: any client holding the session
   * recomputes where its board must be and converges on the same state key.
   */
  readonly sessionId?: string;
}

/**
 * A board comment, as it rides the Matrix TIMELINE.
 *
 * Not a state event, unlike the catalogue. A comment is one message in a
 * conversation, not a record with a single current value: two people commenting
 * on the same shape must not overwrite each other, and state events have
 * exactly one value per key. Timeline events are also `events_default` (0), so
 * commenting needs no power-level opt-in the way writing the catalogue does.
 */
export interface BoardCommentContentDTO {
  readonly boardId: string;
  /** The node this comment anchors to, from the engine's index. */
  readonly nodeId: string;
  readonly body: string;
  /** Pin-precise position within the node, when the engine reported one. */
  readonly point?: { readonly x: number; readonly y: number };
  /**
   * The thread root this replies to, absent on a root comment.
   *
   * Sent as an `m.thread` relation as well, so other Matrix clients render the
   * thread; this field is what THIS app reads, so a malformed relation cannot
   * silently reparent a reply.
   */
  readonly parentId?: string;
  /**
   * Marks the thread rooted at `parentId` resolved.
   *
   * Resolution is its own event rather than an edit or a redaction: a redaction
   * would destroy the discussion, and an edit would need the original author.
   * Anyone who may comment may resolve.
   */
  readonly resolves?: string;
}

/** One board comment event, with the id Matrix assigned it. */
/**
 * A room's board comments as a data layer holds them, and how far back they go.
 *
 * `complete` is PROVEN, never assumed: it means a load walked back until the
 * server had nothing older to offer. A layer answering from a window it happens
 * to hold says `false`, because it has not looked — and the board layer turns
 * that into a page whose reach is unknown rather than one claiming to start the
 * history.
 */
export interface BoardCommentHistoryDTO {
  readonly comments: BoardCommentEventDTO[];
  readonly complete: boolean;
  /**
   * Whether asking for more would fetch anything.
   *
   * A SEPARATE question from `complete`, and not derivable from the comments:
   * a step back through an encrypted room's history is several `/messages`
   * pages of ordinary traffic, and may legitimately contain no board comments
   * at all while the server's continuation advances. A caller that inferred
   * "cannot page" from a step that added nothing would take the control away
   * and strand every older comment behind that quiet stretch.
   *
   * False with `complete` false means this layer has no pagination — it is
   * answering from whatever window it happens to hold and cannot reach past it.
   */
  readonly canExtend: boolean;
}

export interface BoardCommentEventDTO {
  readonly eventId: string;
  readonly sender: string;
  readonly ts: number;
  readonly content: BoardCommentContentDTO;
}

export interface BoardStateEventDTO {
  readonly boardId: string;
  readonly content: BoardEventContentDTO;
}

/** The four CryptPad workspace applications a document can be. */
export type WorkspaceDocKind = "doc" | "sheet" | "slide" | "form";

/** What a caller may do with a workspace document. */
export type WorkspaceCapability = "view" | "edit";

/**
 * Who a workspace document is shared with.
 *
 * Five kinds, because the sharing model has to express audiences Matrix cannot: a
 * link, a whole server, an IdP group, and an owner sharing into a room they are not
 * a member of. Only `room`/`space` defers to Matrix membership.
 *
 * `value` is always a STABLE identifier — an MXID, a room id, a server name, or a
 * Keycloak group UUID. Never a group name or path: those are mutable, and an
 * identifier used in authorization has to be immutable (spec invariant 7.11).
 */
export type WorkspacePrincipalDTO =
  | { readonly kind: "user"; readonly value: string }
  | { readonly kind: "room"; readonly value: string }
  | { readonly kind: "space"; readonly value: string }
  | { readonly kind: "domain"; readonly value: string }
  | { readonly kind: "idp-group"; readonly value: string }
  /** `value` is the share token's HASH; the token itself is shown once, at grant. */
  | { readonly kind: "link"; readonly value: string; readonly domain?: string };

export interface WorkspaceAclEntryDTO {
  readonly principal: WorkspacePrincipalDTO;
  readonly capability: WorkspaceCapability;
}

/**
 * One workspace document, as the app sees it.
 *
 * A document is a **user-owned object in gateway custody** — not a room artifact.
 * That is the whole difference from the earlier design: the bytes and the CryptPad
 * session key live in `workspace-gateway`, which authorises every release against an
 * ACL, so a document needs no encrypted room, no room at all, and no crypto setup
 * before it can be opened.
 */
export interface WorkspaceDocDTO {
  readonly docId: string;
  readonly kind: WorkspaceDocKind;
  readonly title: string;
  readonly lifecycle: "active" | "archived" | "deleted";
  /** MXID of the owner. The owner always has `edit` and needs no ACL row. */
  readonly owner: string;
  readonly updatedAt: number;
}

/** An opened document: its content, its session key, and what this caller may do. */
export interface WorkspaceDocContentDTO {
  readonly docId: string;
  readonly title: string;
  readonly kind: WorkspaceDocKind;
  readonly capability: WorkspaceCapability;
  /** CryptPad's collaborative session key, released only to an authorised caller. */
  readonly sessionKey: string | null;
  /** Document bytes, or `null` before the first save. */
  readonly content: Uint8Array | null;
}

/** The result of granting access. `shareToken` is returned ONCE, for a link grant. */
export interface WorkspaceGrantResultDTO {
  readonly granted: WorkspacePrincipalDTO["kind"];
  readonly capability: WorkspaceCapability;
  readonly shareToken?: string;
}

/**
 * A board's thumbnail, in its OWN state event keyed by board id.
 *
 * Deliberately not a field on `BoardEventContentDTO`. Matrix replaces a state
 * event wholesale and offers no compare-and-swap, so recording a thumbnail by
 * read-modify-writing the catalogue entry would restore whatever title and
 * lifecycle were read — undoing a rename or an archive another client made in
 * between. Separating them means a thumbnail write can only ever lose to
 * another thumbnail write.
 */
export interface BoardThumbnailContentDTO {
  readonly uri: string;
  readonly updatedAt: number;
}

export interface BoardThumbnailEventDTO {
  readonly boardId: string;
  readonly content: BoardThumbnailContentDTO;
}
