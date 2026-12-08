import type { AdminUserDTO, AdminRoomDTO } from "@chat/contracts/dtos/admin";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import { InMemoryDataLayer, type InMemoryDataLayerSeed } from "../in-memory-data-layer";

/**
 * Deterministic in-memory data layer for Playwright E2E of post-login flows.
 *
 * Dynamic-imported by `selectDataLayer` ONLY under `import.meta.env.DEV &&
 * VITE_E2E === "1"`. `DEV` is a compile-time `false` in any production build, so
 * this module (and `InMemoryDataLayer`) are dead-code eliminated from prod — a
 * prod build can never ship it, even with VITE_E2E=1. Activated by the E2E dev
 * server (`npm run dev:e2e`).
 *
 * Seeded SIGNED IN as a SERVER ADMIN so specs boot straight into the Shell and
 * exercise room list → open room → send AND the manage console (Users/rooms). The
 * real-WebDataLayer boot/sign-in path is covered separately (sign-in.spec.ts).
 */
const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice Agent",
  serverUrl: "https://chat.agency.gov",
  deviceId: "E2E_DEVICE",
  authType: "password",
};

function room(
  id: string,
  name: string,
  lastActivityTs: number,
  joinRule: RoomDetailDTO["joinRule"] = "public",
): RoomDetailDTO {
  return {
    id,
    name,
    memberCount: 3,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    encryption: { kind: "off" },
    powerLevel: 0,
    lastActivityTs,
    joinRule,
    historyVisibility: "shared",
    spaceIds: [],
  };
}

function message(
  id: string,
  roomId: string,
  sender: string,
  name: string,
  ts: number,
  text: string,
): EventDTO {
  return {
    id,
    roomId,
    senderId: sender,
    senderDisplayName: name,
    ts,
    content: { kind: "text", plain: text },
    reactions: [],
    status: "sent",
  };
}

const GENERAL = "!general:agency.gov";
const ENGINEERING = "!engineering:agency.gov";
const SCALE = "!scaleroom:agency.gov";
// One invite-only channel so the sidebar's lock affordance (a `#` becomes a lock
// glyph, title "Invite-only channel") is assertable in a real browser — every
// other seeded channel is public. See e2e/org-sidebar.spec.ts.
const CLASSIFIED = "!classified:agency.gov";

// A large room so Playwright can exercise timeline VIRTUALIZATION in a real browser
// (e2e/timeline.spec.ts) — jsdom has no layout, so the unit suite can't. 300 messages
// far exceed a viewport and the initial page, so only a small window is ever rendered.
const scaleMessages: EventDTO[] = Array.from({ length: 300 }, (_, i) =>
  message(
    `$s${String(i).padStart(3, "0")}`,
    SCALE,
    i % 2 === 0 ? "@bob:agency.gov" : "@alice:agency.gov",
    i % 2 === 0 ? "Bob Builder" : "Alice Agent",
    1_700_000_000_000 + i * 60_000,
    `Scale message number ${String(i)}`,
  ),
);

const adminUsers: AdminUserDTO[] = [
  {
    userId: "@alice:agency.gov",
    displayName: "Alice Agent",
    isServerAdmin: true,
    deactivated: false,
  },
  {
    userId: "@bob:agency.gov",
    displayName: "Bob Builder",
    isServerAdmin: false,
    deactivated: false,
  },
  {
    userId: "@carol:agency.gov",
    displayName: "Carol Coder",
    isServerAdmin: false,
    deactivated: true,
  },
];

// Server-wide rooms for the manage console's "All rooms" view — deliberately
// INCLUDING rooms Alice isn't a member of (org-wide oversight via the Admin API),
// so the destroy-room flow has something to act on independent of her own rooms.
const adminRooms: AdminRoomDTO[] = [
  {
    roomId: "!townhall:agency.gov",
    name: "Town Hall",
    joinedMembers: 42,
    encrypted: false,
    isPublic: true,
    isSpace: false,
    creator: "@alice:agency.gov",
  },
  {
    roomId: "!secret-ops:agency.gov",
    name: "Secret Ops",
    joinedMembers: 4,
    encrypted: true,
    isPublic: false,
    isSpace: false,
    creator: "@bob:agency.gov",
  },
];

const SEED: InMemoryDataLayerSeed = {
  session: SESSION,
  powerLevels: {
    [GENERAL]: {
      defaultUserLevel: 0,
      events: {},
      users: { "@alice:agency.gov": 100 },
      redact: 50,
      invite: 0,
      stateDefault: 50,
      ownLevel: 100,
    },
  },
  serverAdmin: true,
  adminUsers,
  adminRooms,
  rooms: [
    room(SCALE, "scaleroom", 3),
    room(GENERAL, "general", 2),
    room(ENGINEERING, "engineering", 1),
    room(CLASSIFIED, "classified", 0, "invite"),
  ],
  timelines: {
    [SCALE]: scaleMessages,
    [GENERAL]: [
      message(
        "$e1",
        GENERAL,
        "@bob:agency.gov",
        "Bob Builder",
        1_700_000_000_000,
        "Welcome to the team",
      ),
      message(
        "$e2",
        GENERAL,
        "@alice:agency.gov",
        "Alice Agent",
        1_700_000_001_000,
        "Thanks, glad to be here",
      ),
    ],
    [ENGINEERING]: [
      message(
        "$e3",
        ENGINEERING,
        "@carol:agency.gov",
        "Carol Coder",
        1_699_999_000_000,
        "Deploy is green",
      ),
    ],
  },
};

export function createE2EDataLayer(): InMemoryDataLayer {
  const layer = new InMemoryDataLayer(SEED);
  // A persistent typer in ENGINEERING so the typing status line (design dossier
  // demo 01) is screenshot-able on the dev:e2e server. Deliberately NOT general:
  // unit tests boot into general and a seeded typer there could flake them.
  layer.simulateTyping(ENGINEERING, ["@bob:agency.gov"]);
  return layer;
}
