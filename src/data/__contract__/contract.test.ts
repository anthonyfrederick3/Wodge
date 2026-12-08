import { describe, it, expect, vi } from "vitest";
import { type MatrixClient } from "matrix-js-sdk";
import { encodeRecoveryKey } from "matrix-js-sdk/lib/crypto-api";
import { encodeBase64 } from "matrix-js-sdk/lib/base64";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { MemberDTO, PowerLevelsDTO } from "@chat/contracts/dtos/admin";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import type { DataLayerEvent } from "@chat/contracts/events";
import { DataLayerError } from "../errors";
import { InMemoryDataLayer, type SeededMember } from "../in-memory-data-layer";
import { describeReactionContract } from "./reaction-contract";
import { describeEditContract } from "./edit-contract";
import { describeAdminRedactContract, describeRedactionContract } from "./redaction-contract";
import { describeOutboundContract } from "./outbound-contract";
import { describeMembersContract } from "./members-contract";
import { describeTimelinePaginationContract } from "./timeline-pagination-contract";
import { describeReadReceiptContract } from "./read-receipt-contract";
import { describeTypingContract } from "./typing-contract";
import { describeModerationContract } from "./moderation-contract";
import { describeMembershipContract } from "./membership-contract";
import { describeDmContract } from "./dm-contract";
import { describePublicRoomsContract } from "./public-rooms-contract";
import { describePublicSpacesContract } from "./public-spaces-contract";
import { describeBannedMembersContract } from "./banned-members-contract";
import { describeBoardsContract } from "./boards-contract";
import { describeWorkspaceContract } from "./workspace-contract";
import { describeInvitesContract } from "./invites-contract";
import { describeCreateRoomContract } from "./create-room-contract";
import { describeUpdateRoomContract } from "./update-room-contract";
import { describeCreateSpaceContract } from "./create-space-contract";
import { describeSpaceChildrenContract } from "./space-children-contract";
import { describeSpaceRoomsContract } from "./space-rooms-contract";
import { describeInviteUserContract } from "./invite-user-contract";
import { describeInvitePolicyContract } from "./invite-policy-contract";
import { describeAvatarContract } from "./avatar-contract";
import { describeProfileAvatarContract } from "./profile-avatar-contract";
import { describeAuditContract } from "./audit-contract";
import { describeSpacesContract } from "./spaces-contract";
import { describeEncryptionContract } from "./encryption-contract";
import { describeDevicesContract, type SeededDevice } from "./devices-contract";
import { describeSsoStartContract } from "./sso-start-contract";
import { describeServerAdminContract } from "./server-admin-contract";
import { WebDataLayer, type CreateClientFn } from "../web/WebDataLayer";
import {
  makeWebContractHarness,
  makeWebOutboundHarness,
  makeWebMembersHarness,
  makeWebTimelineHarness,
  makeWebReceiptsHarness,
  makeWebTypingHarness,
  makeWebModerationHarness,
  makeWebMembershipHarness,
  makeWebDmHarness,
  makeWebPublicRoomsHarness,
  makeWebPublicSpacesHarness,
  makeWebBannedMembersHarness,
  makeWebBoardsHarness,
  makeWebInvitesHarness,
  makeWebCreateRoomHarness,
  makeWebUpdateRoomHarness,
  makeWebCreateSpaceHarness,
  makeWebSpaceChildrenHarness,
  makeWebSpaceRoomsHarness,
  makeWebInviteUserHarness,
  makeWebInvitePolicyHarness,
  makeWebAvatarHarness,
  makeWebProfileAvatarHarness,
  makeWebAuditHarness,
  makeWebSpacesHarness,
} from "./web-harness";

/**
 * Contract test suite for `MatrixDataLayer`.
 *
 * Each implementation in `IMPLEMENTATIONS` provides a `TestHarness` factory
 * that exposes the layer alongside abstract seeding helpers. Tests never cast
 * the layer back to a concrete class; when `TauriDataLayer` and `WebDataLayer`
 * land, they implement the same harness shape (using whatever mocks they need
 * underneath) and append one entry to `IMPLEMENTATIONS`.
 *
 * What this suite covers is the SHAPE and CORE BEHAVIORS of the contract —
 * not exhaustive feature parity. Each implementation will still have its own
 * unit/integration tests for transport-specific concerns.
 */

const ALICE_SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEVABC123",
};

function adminRoom(id: string, overrides: Partial<RoomDetailDTO> = {}): RoomDetailDTO {
  return {
    id,
    name: id.replace(/^!/, "").split(":")[0] ?? id,
    memberCount: 2,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    encryption: { kind: "off" },
    powerLevel: 100,
    lastActivityTs: Date.now(),
    joinRule: "public",
    historyVisibility: "shared",
    spaceIds: [],
    ...overrides,
  };
}

function adminPowerLevels(overrides: Partial<PowerLevelsDTO> = {}): PowerLevelsDTO {
  return {
    defaultUserLevel: 0,
    events: {},
    users: { "@alice:agency.gov": 100 },
    redact: 50,
    invite: 0,
    stateDefault: 50,
    ownLevel: 100,
    ...overrides,
  };
}

/**
 * Abstract harness every implementation provides. The methods seed state and
 * simulate events without exposing any implementation-specific surface.
 *
 * For native data layers (Tauri, Web) these will route through the mocked
 * underlying SDK rather than a direct in-memory store, but the harness shape
 * stays the same so tests stay portable.
 */
interface TestHarness {
  layer: MatrixDataLayer;
  seedRoom: (room: RoomDetailDTO) => void;
  seedPowerLevels: (roomId: string, pl: PowerLevelsDTO) => void;
  simulate: (event: DataLayerEvent) => void;
}

interface ImplementationCase {
  name: string;
  signedIn: () => TestHarness;
  signedOut: () => TestHarness;
}

function inMemoryHarness(session: SessionDTO | null): TestHarness {
  const mock = session === null ? new InMemoryDataLayer() : new InMemoryDataLayer({ session });
  return {
    layer: mock,
    seedRoom: (room) => {
      mock.seed({ rooms: [room] });
    },
    seedPowerLevels: (roomId, pl) => {
      mock.seed({ powerLevels: { [roomId]: pl } });
    },
    simulate: (event) => {
      mock.simulate(event);
    },
  };
}

const IMPLEMENTATIONS: ImplementationCase[] = [
  {
    name: "InMemoryDataLayer",
    signedIn: () => inMemoryHarness(ALICE_SESSION),
    signedOut: () => inMemoryHarness(null),
  },
];

describe.each(IMPLEMENTATIONS)("$name — MatrixDataLayer contract", ({ signedIn, signedOut }) => {
  describe("capabilities()", () => {
    it("returns a Capabilities object with all flags as booleans", () => {
      const { layer } = signedIn();
      const caps = layer.capabilities();
      expect(typeof caps.tantivySearch).toBe("boolean");
      expect(typeof caps.nativePush).toBe("boolean");
      expect(typeof caps.backgroundSync).toBe("boolean");
      expect(typeof caps.fileSystemStorage).toBe("boolean");
      expect(typeof caps.typing).toBe("boolean");
    });
  });

  describe("currentSession()", () => {
    it("returns null when not signed in", async () => {
      const { layer } = signedOut();
      await expect(layer.currentSession()).resolves.toBeNull();
    });

    it("returns the session when signed in", async () => {
      const { layer } = signedIn();
      const session = await layer.currentSession();
      expect(session).not.toBeNull();
      expect(session?.userId).toBe(ALICE_SESSION.userId);
    });
  });

  describe("registerAccount()", () => {
    it.each([
      ["an empty username", "https://m.example", "", "secret"],
      ["an empty password", "https://m.example", "alice", ""],
      ["a malformed server URL", "not-a-url", "alice", "secret"],
    ])("rejects with InvalidInput on %s", async (_case, server, username, password) => {
      const { layer } = signedOut();
      await expect(layer.registerAccount(server, username, password)).rejects.toSatisfy(
        (err) => DataLayerError.is(err) && err.code === "InvalidInput",
      );
    });
  });

  describe("loginPassword()", () => {
    it("rejects with InvalidInput on empty username", async () => {
      const { layer } = signedOut();
      await expect(layer.loginPassword("https://m.example", "", "secret")).rejects.toSatisfy(
        (err) => DataLayerError.is(err) && err.code === "InvalidInput",
      );
    });

    it("rejects with InvalidInput on empty password", async () => {
      const { layer } = signedOut();
      await expect(layer.loginPassword("https://m.example", "alice", "")).rejects.toSatisfy(
        (err) => DataLayerError.is(err) && err.code === "InvalidInput",
      );
    });

    it("rejects with InvalidInput when the server URL is malformed", async () => {
      const { layer } = signedOut();
      await expect(layer.loginPassword("not-a-url", "alice", "secret")).rejects.toSatisfy(
        (err) => DataLayerError.is(err) && err.code === "InvalidInput",
      );
    });

    it("establishes a session on success", async () => {
      const { layer } = signedOut();
      const session = await layer.loginPassword(
        "https://chat.agency.gov",
        "@alice:agency.gov",
        "secret",
      );
      expect(session.userId).toBe("@alice:agency.gov");
      await expect(layer.currentSession()).resolves.toMatchObject({
        userId: "@alice:agency.gov",
      });
    });
  });

  describe("logout()", () => {
    it("clears the session", async () => {
      const { layer } = signedIn();
      await layer.logout();
      await expect(layer.currentSession()).resolves.toBeNull();
    });
  });

  describe("listRooms()", () => {
    it("rejects with NotAuthenticated when no session is active", async () => {
      const { layer } = signedOut();
      await expect(layer.listRooms({})).rejects.toSatisfy(
        (err) => DataLayerError.is(err) && err.code === "NotAuthenticated",
      );
    });

    it("returns an empty array when there are no rooms", async () => {
      const { layer } = signedIn();
      const rooms = await layer.listRooms({});
      expect(rooms).toEqual([]);
    });

    it("returns all rooms sorted by lastActivityTs descending", async () => {
      const { layer, seedRoom } = signedIn();
      seedRoom(adminRoom("!a:server", { lastActivityTs: 3 }));
      seedRoom(adminRoom("!b:server", { lastActivityTs: 2 }));
      seedRoom(adminRoom("!c:server", { lastActivityTs: 1 }));
      const rooms = await layer.listRooms({});
      expect(rooms).toHaveLength(3);
      expect(rooms.map((r) => r.id)).toEqual(["!a:server", "!b:server", "!c:server"]);
    });

    it("exposes the room join rule on list rows", async () => {
      const { layer, seedRoom } = signedIn();
      seedRoom(adminRoom("!jr:server", { joinRule: "invite" }));
      const rooms = await layer.listRooms({});
      expect(rooms.find((r) => r.id === "!jr:server")?.joinRule).toBe("invite");
    });
  });

  describe("getRoom()", () => {
    it("rejects with NotFound for unknown rooms", async () => {
      const { layer } = signedIn();
      await expect(layer.getRoom("!missing:server")).rejects.toSatisfy(
        (err) => DataLayerError.is(err) && err.code === "NotFound",
      );
    });

    it("returns the seeded RoomDetailDTO", async () => {
      const { layer, seedRoom } = signedIn();
      seedRoom(adminRoom("!a:server"));
      const room = await layer.getRoom("!a:server");
      expect(room.id).toBe("!a:server");
      expect(room.joinRule).toBe("public");
    });
  });

  describe("sendMessage()", () => {
    it("returns a pending event echoing the txnId", async () => {
      const { layer, seedRoom } = signedIn();
      seedRoom(adminRoom("!a:server"));
      const echo = await layer.sendMessage("!a:server", { kind: "text", plain: "hello" }, "txn-1");
      expect(echo.status).toBe("pending");
      expect(echo.txnId).toBe("txn-1");
      expect(echo.id.startsWith("local:")).toBe(true);
    });

    it("rejects empty text content with InvalidInput", async () => {
      const { layer, seedRoom } = signedIn();
      seedRoom(adminRoom("!a:server"));
      await expect(
        layer.sendMessage("!a:server", { kind: "text", plain: "   " }, "txn-x"),
      ).rejects.toSatisfy((err) => DataLayerError.is(err) && err.code === "InvalidInput");
    });

    it("rejects send to unknown room with NotFound", async () => {
      const { layer } = signedIn();
      await expect(
        layer.sendMessage("!missing:server", { kind: "text", plain: "hi" }, "txn-y"),
      ).rejects.toSatisfy((err) => DataLayerError.is(err) && err.code === "NotFound");
    });
  });

  describe("admin permissions", () => {
    it("rejects setPowerLevel with Forbidden when ownLevel < 100", async () => {
      const { layer, seedRoom, seedPowerLevels } = signedIn();
      seedRoom(adminRoom("!a:server"));
      seedPowerLevels("!a:server", adminPowerLevels({ ownLevel: 50 }));
      await expect(layer.setPowerLevel("!a:server", "@bob:server", 100)).rejects.toSatisfy(
        (err) => DataLayerError.is(err) && err.code === "Forbidden",
      );
    });

    it("accepts setPowerLevel when ownLevel >= 100", async () => {
      const { layer, seedRoom, seedPowerLevels } = signedIn();
      seedRoom(adminRoom("!a:server"));
      seedPowerLevels("!a:server", adminPowerLevels());
      await expect(layer.setPowerLevel("!a:server", "@bob:server", 50)).resolves.toBeUndefined();
    });
  });

  describe("subscribe()", () => {
    it("calls the handler when an event of the matching type is simulated", () => {
      const { layer, simulate } = signedIn();
      const handler = vi.fn();
      layer.subscribe("room.removed", handler);
      simulate({ type: "room.removed", roomId: "!a:server" });
      expect(handler).toHaveBeenCalledOnce();
      expect(handler).toHaveBeenCalledWith({ type: "room.removed", roomId: "!a:server" });
    });

    it("does not call the handler for a different event type", () => {
      const { layer, simulate } = signedIn();
      const handler = vi.fn();
      layer.subscribe("room.removed", handler);
      simulate({ type: "push.token_invalidated" });
      expect(handler).not.toHaveBeenCalled();
    });

    it("detaches the handler when the returned Unsubscribe is invoked", () => {
      const { layer, simulate } = signedIn();
      const handler = vi.fn();
      const unsub = layer.subscribe("room.removed", handler);
      unsub();
      simulate({ type: "room.removed", roomId: "!a:server" });
      expect(handler).not.toHaveBeenCalled();
    });

    it("narrows the handler arg correctly for the multi-variant session.state type", () => {
      const { layer, simulate } = signedIn();
      let received: { state: string } | null = null;
      layer.subscribe("session.state", (e) => {
        received = e;
      });
      simulate({ type: "session.state", state: "online" });
      expect(received).toEqual({ type: "session.state", state: "online" });
    });
  });

  describe("push", () => {
    it("starts disabled and toggles on enablePush()", async () => {
      const { layer } = signedIn();
      const initial = await layer.pushStatus();
      expect(initial.enabled).toBe(false);
      const status = await layer.enablePush();
      expect(status.enabled).toBe(true);
      expect(typeof status.lastRegisteredAt).toBe("number");
    });

    it("toggles off on disablePush()", async () => {
      const { layer } = signedIn();
      await layer.enablePush();
      await layer.disablePush();
      await expect(layer.pushStatus()).resolves.toMatchObject({ enabled: false });
    });
  });
});

// Reaction behavioral parity: InMemory runs the full suite above plus the
// reaction block; Web runs only the reaction block (it still has unsupported
// methods, so it is deliberately NOT in IMPLEMENTATIONS).
describeReactionContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedMessage: (roomId, event) => {
      layer.seed({ timelines: { [roomId]: [event] } });
    },
  };
});

describeReactionContract("WebDataLayer", makeWebContractHarness);

// Edit behavioral parity, same pattern: InMemory + the reaction-scoped Web
// harness (which also seeds findable messages).
describeEditContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedMessage: (roomId, event) => {
      layer.seed({ timelines: { [roomId]: [event] } });
    },
  };
});

describeEditContract("WebDataLayer", makeWebContractHarness);

// Redaction parity across both layers.
describeRedactionContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedMessage: (roomId, event) => {
      layer.seed({ timelines: { [roomId]: [event] } });
    },
  };
});

describeRedactionContract("WebDataLayer", makeWebContractHarness);

// Admin-redaction parity (redactEvent — moderator deletes another's message).
// InMemory must register the room (redactEvent guards on it), unlike the
// timeline-scan redactMessage path above.
describeAdminRedactContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedMessage: (roomId, event) => {
      layer.seed({ rooms: [adminRoom(roomId)], timelines: { [roomId]: [event] } });
    },
  };
});

describeAdminRedactContract("WebDataLayer", makeWebContractHarness);

// Outbound (resend/cancel) parity across both layers.
describeOutboundContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedFailedEcho: (roomId, txnId) => {
      layer.seed({
        timelines: {
          [roomId]: [
            {
              id: `local:${txnId}`,
              roomId,
              senderId: ALICE_SESSION.userId,
              senderDisplayName: ALICE_SESSION.displayName,
              ts: 1000,
              content: { kind: "text", plain: "queued" },
              reactions: [],
              status: "failed",
              txnId,
              failure: { reason: "offline" },
            },
          ],
        },
      });
    },
  };
});

describeOutboundContract("WebDataLayer", makeWebOutboundHarness);

// Members / power-levels parity across both layers.
describeMembersContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedRoom: (roomId, { members, usersDefault, ownLevel }) => {
      const def = usersDefault ?? 0;
      const memberDtos: MemberDTO[] = members.map((m) => ({
        userId: m.userId,
        displayName: m.displayName,
        powerLevel: m.powerLevel,
        role: m.powerLevel >= 100 ? "admin" : m.powerLevel >= 50 ? "moderator" : "member",
        presence: "offline",
      }));
      layer.seed({
        rooms: [adminRoom(roomId)],
        members: { [roomId]: memberDtos },
        powerLevels: {
          [roomId]: {
            defaultUserLevel: def,
            events: {},
            users: { [ALICE_SESSION.userId]: ownLevel ?? def },
            redact: 50,
            invite: 0,
            stateDefault: 50,
            ownLevel: ownLevel ?? def,
          },
        },
      });
    },
  };
});

describeMembersContract("WebDataLayer", makeWebMembersHarness);

// Timeline pagination parity across both layers.
describeTimelinePaginationContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedTimeline: (roomId, ids) => {
      const events: EventDTO[] = ids.map((id, i) => ({
        id,
        roomId,
        senderId: "@bob:agency.gov",
        senderDisplayName: "Bob",
        ts: i + 1,
        content: { kind: "text", plain: id },
        reactions: [],
        status: "sent",
      }));
      layer.seed({ rooms: [adminRoom(roomId)], timelines: { [roomId]: events } });
    },
  };
});

describeTimelinePaginationContract("WebDataLayer", makeWebTimelineHarness);

// Read-receipt parity across both layers.
describeReadReceiptContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedRoom: (roomId, eventId) => {
      const event: EventDTO = {
        id: eventId,
        roomId,
        senderId: "@bob:agency.gov",
        senderDisplayName: "Bob",
        ts: 1,
        content: { kind: "text", plain: "hi" },
        reactions: [],
        status: "sent",
      };
      layer.seed({ rooms: [adminRoom(roomId)], timelines: { [roomId]: [event] } });
    },
    lastReceiptType: () => layer.receiptCalls.at(-1)?.receiptType ?? null,
  };
});

describeReadReceiptContract("WebDataLayer", makeWebReceiptsHarness);

// Typing parity across both layers.
describeTypingContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedRoom: (roomId) => {
      layer.seed({ rooms: [adminRoom(roomId)] });
    },
    simulateTyping: (roomId, userIds) => {
      layer.simulateTyping(roomId, userIds);
    },
    typingCalls: () => layer.typingCalls,
  };
});

describeTypingContract("WebDataLayer", makeWebTypingHarness);

// Moderation parity across both layers.
describeModerationContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedModeratableRoom: (roomId, targetUserId) => {
      layer.seed({
        rooms: [adminRoom(roomId)],
        members: { [roomId]: [] },
        powerLevels: { [roomId]: adminPowerLevels({ users: { [targetUserId]: 0 } }) },
      });
    },
  };
});

describeModerationContract("WebDataLayer", makeWebModerationHarness);

// Membership (join/leave) parity across both layers.
describeMembershipContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedRoom: (roomId) => {
      layer.seed({ rooms: [adminRoom(roomId)] });
    },
  };
});

describeMembershipContract("WebDataLayer", makeWebMembershipHarness);

// DM (listDms / createDm) parity across both layers.
describeDmContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedDmRoom: (_partner, roomId) => {
      layer.seed({ rooms: [adminRoom(roomId, { isDm: true })] });
    },
    seedNormalRoom: (roomId) => {
      layer.seed({ rooms: [adminRoom(roomId, { isDm: false })] });
    },
  };
});

describeDmContract("WebDataLayer", makeWebDmHarness);

// Public room directory search parity across both layers.
describePublicRoomsContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedDirectory: (rooms) => {
      layer.seed({
        publicRooms: rooms.map((r) => ({
          id: r.id,
          name: r.name,
          ...(r.topic !== undefined ? { topic: r.topic } : {}),
          memberCount: 1,
        })),
      });
    },
  };
});

describePublicRoomsContract("WebDataLayer", makeWebPublicRoomsHarness);

// Public spaces (searchPublicSpaces) parity across both layers.
describePublicSpacesContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedDirectory: (spaces) => {
      layer.seed({
        publicSpaces: spaces.map((s) => ({
          id: s.id,
          name: s.name,
          ...(s.topic !== undefined ? { topic: s.topic } : {}),
          memberCount: 1,
        })),
      });
    },
  };
});

describePublicSpacesContract("WebDataLayer", makeWebPublicSpacesHarness);

// Banned-members (list / unban) parity across both layers.
describeBannedMembersContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedModeratableRoom: (roomId, targetUserId) => {
      layer.seed({
        rooms: [adminRoom(roomId)],
        powerLevels: { [roomId]: adminPowerLevels() },
        members: {
          [roomId]: [
            {
              userId: targetUserId,
              displayName: targetUserId,
              powerLevel: 0,
              role: "member",
              presence: "offline",
            },
          ],
        },
      });
    },
  };
});

describeBannedMembersContract("WebDataLayer", makeWebBannedMembersHarness);

// Board state surface parity across both layers.
describeBoardsContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  // Accumulated here because a `members` seed REPLACES a room's list — seeding
  // one user at a time through the layer alone would drop the previous one.
  const seededMembers = new Map<string, SeededMember[]>();
  return {
    layer,
    // Reaches past the public API on purpose: the parsing rules can only be
    // exercised by content that putBoardEvent would refuse to write.
    writeRawBoardEvent: (roomId, boardId, content) => {
      const internal = layer as unknown as {
        boardEvents: Map<string, Map<string, unknown>>;
      };
      const byBoard = internal.boardEvents.get(roomId) ?? new Map<string, unknown>();
      byBoard.set(boardId, content);
      internal.boardEvents.set(roomId, byBoard);
    },
    seedRoom: (roomId) => {
      layer.seed({
        rooms: [adminRoom(roomId)],
        // `events: {}` is the point: a fresh room has NOT opted in, so
        // `boardsEnabled` must read `state_default` rather than assume 0.
        powerLevels: { [roomId]: adminPowerLevels({ events: { "m.room.name": 50 } }) },
      });
    },
    seedMember: (roomId, userId, membership) => {
      const list = seededMembers.get(roomId) ?? [];
      list.push({
        userId,
        displayName: userId,
        powerLevel: 0,
        role: "member",
        presence: "offline",
        membership,
      });
      seededMembers.set(roomId, list);
      layer.seed({ members: { [roomId]: list } });
    },
    // Modelled state rather than an HTTP stub: this layer IS the relay as far as
    // its callers are concerned, so the outcome is something it can be told.
    stageSyncTicket: (outcome) => {
      // Staged for ANY board, matching how the web harness stubs fetch: the relay
      // is reached per request, so "the service is down" is not a fact about one
      // board id. Keyed narrowly, an outage staged for one board would let a
      // malformed id succeed and hide a precedence bug.
      layer.seed({ boardSyncOutcomes: { "*": outcome } });
    },
    seedRaisedStateDefaultRoom: (roomId) => {
      layer.seed({
        rooms: [adminRoom(roomId)],
        // No m.room.power_levels entry: the raised state_default is what decides.
        stateDefaults: { [roomId]: 100 },
        powerLevels: { [roomId]: adminPowerLevels({ ownLevel: 50, events: {} }) },
      });
    },
    seedPreCeremonyProvisionedRoom: (roomId) => {
      layer.seed({
        rooms: [adminRoom(roomId)],
        // What enableBoards wrote before the ceremony overrides existed.
        powerLevels: {
          [roomId]: adminPowerLevels({
            events: {
              "us.teambespin.chat.board": 0,
              "us.teambespin.chat.board.thumbnail": 0,
            },
          }),
        },
      });
    },
    seedUnreconfigurableRoom: (roomId) => {
      layer.seed({
        rooms: [adminRoom(roomId)],
        powerLevels: {
          [roomId]: adminPowerLevels({
            ownLevel: 50,
            // May send m.room.power_levels (50 >= 50) but cannot lower a board
            // entry currently set to 100.
            events: { "m.room.power_levels": 50, "us.teambespin.chat.board": 100 },
          }),
        },
      });
    },
  };
});

describeBoardsContract("WebDataLayer", makeWebBoardsHarness);

// Workspace documents. Run against the in-memory layer only, on purpose: the web
// layer holds no documents, no session keys and no ACL, and makes no authorization
// decision — it forwards to `workspace-gateway`. What the web layer CAN get wrong is
// mapping the gateway's responses (especially 503 -> retryable, never Forbidden), and
// that is unit-tested directly in `workspace-gateway-client.test.ts`. The real rules
// live in the gateway's own suite plus its live end-to-end checks.
describeWorkspaceContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  const internal = layer as unknown as {
    session: { userId: string } | null;
    workspaceGroups: Map<string, string[]>;
  };
  return {
    layer,
    asUser: (userId) => {
      internal.session = { ...(internal.session ?? {}), userId };
    },
    setGroups: (userId, groups) => {
      internal.workspaceGroups.set(userId, groups);
    },
  };
});

// Invites (listInvites) parity across both layers.
describeInvitesContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedInvite: ({ roomId, name, inviterId, isDm }) => {
      layer.seed({ invites: [{ roomId, name, inviterId, isDm: isDm ?? false }] });
    },
  };
});

describeInvitesContract("WebDataLayer", makeWebInvitesHarness);

// Create-room parity across both layers.
describeCreateRoomContract("InMemoryDataLayer", () => ({
  // E2EE-ready so the encrypted-create contract case is allowed (matches the bar the
  // Web layer enforces).
  layer: new InMemoryDataLayer({
    session: ALICE_SESSION,
    encryption: { available: true, crossSigningReady: true, keyBackupEnabled: true },
  }),
}));

describeCreateRoomContract("WebDataLayer", () => makeWebCreateRoomHarness());

it("WebDataLayer.createRoom rejects an encrypted room when crypto is unavailable", async () => {
  const { layer } = makeWebCreateRoomHarness({ crypto: "off" });
  await expect(
    layer.createRoom({ name: "Secret", visibility: "private", invite: [], encrypted: true }),
  ).rejects.toMatchObject({ code: "Unsupported" });
});

it("WebDataLayer.createRoom rejects an encrypted room when E2EE is set up only partially", async () => {
  // Crypto is up but cross-signing/backup aren't ready — an encrypted room's keys
  // couldn't be cross-signed/backed up, so it must be refused.
  const { layer } = makeWebCreateRoomHarness({ crypto: "incomplete" });
  await expect(
    layer.createRoom({ name: "Secret", visibility: "private", invite: [], encrypted: true }),
  ).rejects.toMatchObject({ code: "Unsupported" });
});

// Update-room (settings edit) parity across both layers.
describeUpdateRoomContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({
    session: ALICE_SESSION,
    // enableRoomEncryption guards on E2EE readiness (parity with createRoom).
    encryption: { available: true, crossSigningReady: true, keyBackupEnabled: true },
  });
  return {
    layer,
    seedRoom: ({ id, name }) => {
      layer.seed({ rooms: [adminRoom(id, { name })] });
    },
  };
});

describeUpdateRoomContract("WebDataLayer", makeWebUpdateRoomHarness);

// Create-space parity across both layers.
describeCreateSpaceContract("InMemoryDataLayer", () => ({
  layer: new InMemoryDataLayer({ session: ALICE_SESSION }),
}));

describeCreateSpaceContract("WebDataLayer", makeWebCreateSpaceHarness);

// Space children (add/remove room) parity across both layers.
describeSpaceChildrenContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedSpace: (spaceId) => {
      layer.seed({ spaces: [{ id: spaceId, name: "Space", childCount: 0 }] });
    },
  };
});

describeSpaceChildrenContract("WebDataLayer", makeWebSpaceChildrenHarness);

// Space rooms (getSpaceRooms — hierarchy-backed discover view) parity.
describeSpaceRoomsContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seed: () => {
      const spaceId = "!space:agency.gov";
      layer.seed({
        spaces: [{ id: spaceId, name: "Space", childCount: 2 }],
        spaceChildren: {
          [spaceId]: [
            { id: "!alpha:agency.gov", name: "Alpha", kind: "room", suggested: false },
            { id: "!beta:agency.gov", name: "Beta", kind: "room", suggested: true },
          ],
        },
        // Alpha is joined (in the room store); Beta is not.
        rooms: [adminRoom("!alpha:agency.gov", { name: "Alpha" })],
      });
      return { spaceId };
    },
  };
});

describeSpaceRoomsContract("WebDataLayer", makeWebSpaceRoomsHarness);

// Invite-user parity across both layers.
describeInviteUserContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedRoom: (roomId) => {
      layer.seed({ rooms: [adminRoom(roomId)] });
    },
  };
});

describeInviteUserContract("WebDataLayer", makeWebInviteUserHarness);

// Invite-policy (m.room.power_levels.invite) parity across both layers.
describeInvitePolicyContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedRoom: (roomId, { invite, ownLevel }) => {
      layer.seed({
        rooms: [adminRoom(roomId)],
        powerLevels: {
          [roomId]: adminPowerLevels({
            invite,
            ownLevel,
            users: { [ALICE_SESSION.userId]: ownLevel },
          }),
        },
      });
    },
  };
});

describeInvitePolicyContract("WebDataLayer", makeWebInvitePolicyHarness);

// Avatar (setRoomAvatar) parity across both layers.
describeAvatarContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedRoom: (roomId) => {
      layer.seed({ rooms: [adminRoom(roomId)] });
    },
  };
});

describeAvatarContract("WebDataLayer", makeWebAvatarHarness);

// Profile avatar (setProfileAvatar) parity across both layers.
describeProfileAvatarContract("InMemoryDataLayer", () => {
  // Start signed-out so the unauthenticated case is exercisable; signIn seeds it.
  const layer = new InMemoryDataLayer();
  return {
    layer,
    signIn: () => {
      layer.seed({ session: ALICE_SESSION });
    },
  };
});

describeProfileAvatarContract("WebDataLayer", makeWebProfileAvatarHarness);

// Audit log (getAuditLog read semantics) parity across both layers.
describeAuditContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seed: (entries) => {
      layer.seed({
        auditLog: entries.map((e, i) => ({
          ts: `2026-06-25T00:00:0${String(i)}.000Z`,
          version: 1,
          requestId: `r${String(i)}`,
          actor: { userId: ALICE_SESSION.userId, deviceId: ALICE_SESSION.deviceId },
          action: e.action,
          result: "success",
          sessionId: "s1",
          prevHash: "sha256:0",
          ...(e.roomId !== undefined ? { target: { roomId: e.roomId } } : {}),
        })),
      });
      return Promise.resolve();
    },
  };
});

describeAuditContract("WebDataLayer", makeWebAuditHarness);

// Spaces (listSpaces / getSpaceTree) parity across both layers.
describeSpacesContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedSpace: ({ spaceId, name, children }) => {
      layer.seed({
        spaces: [{ id: spaceId, name, childCount: children.length }],
        spaceChildren: {
          [spaceId]: children.map((c) => ({
            id: c.roomId,
            name: c.name,
            kind: c.isSpace === true ? "space" : "room",
            suggested: c.suggested ?? false,
          })),
        },
      });
    },
  };
});

describeSpacesContract("WebDataLayer", makeWebSpacesHarness);

// Encryption state + bootstrap (E2EE, M5) parity across both layers. Both report
// unavailable when signed out; a fresh WebDataLayer never calls createClient (no
// login), so the default (real) factory is safe for the signed-out case. The
// bootstrap case drives a signed-in layer whose crypto readiness flips as
// bootstrap runs (InMemory natively; Web via a crypto-capable fake client).

/**
 * The CryptoApi surface `bootstrapEncryption` drives, with readiness that flips
 * as bootstrap runs. Shared by the bootstrappable and devices harnesses.
 */
function makeBootstrappableCryptoApi() {
  let crossSigning = false;
  let secretStorage = false;
  let backup: string | null = null;
  // Record the passphrase the layer threads into key derivation, so a case can
  // assert the passphrase actually reaches createRecoveryKeyFromPassphrase
  // (never a random-key branch).
  let recordedPassphrase: string | undefined;
  const cryptoApi = {
    isCrossSigningReady: () => Promise.resolve(crossSigning),
    // Server-authoritative "account set up" check: false while fresh (bootstrap proceeds),
    // true once bootstrapped (the data-loss guard would then refuse a reset).
    userHasCrossSigningKeys: () => Promise.resolve(crossSigning),
    isSecretStorageReady: () => Promise.resolve(secretStorage),
    getActiveSessionBackupVersion: () => Promise.resolve(backup),
    getKeyBackupInfo: () => Promise.resolve(backup !== null ? { version: backup } : null),
    isKeyBackupTrusted: () =>
      Promise.resolve({ trusted: backup !== null, matchesDecryptionKey: backup !== null }),
    bootstrapCrossSigning: async (opts: {
      authUploadDeviceSigningKeys?: (mk: (a: unknown) => Promise<void>) => Promise<void>;
    }) => {
      await opts.authUploadDeviceSigningKeys?.(() => Promise.resolve());
      crossSigning = true;
    },
    bootstrapSecretStorage: async (opts: {
      setupNewKeyBackup?: boolean;
      createSecretStorageKey?: () => Promise<{ encodedPrivateKey?: string }>;
    }) => {
      await opts.createSecretStorageKey?.();
      secretStorage = true;
      if (opts.setupNewKeyBackup === true) backup = "1";
    },
    createRecoveryKeyFromPassphrase: (passphrase?: string) => {
      recordedPassphrase = passphrase;
      return Promise.resolve({
        privateKey: new Uint8Array(),
        encodedPrivateKey: "EsRecoveryKeyFake",
      });
    },
    getSecretStorageStatus: () =>
      Promise.resolve({
        ready: secretStorage,
        defaultKeyId: secretStorage ? "ss-key" : null,
        secretStorageKeyValidityMap: {},
      }),
    loadSessionBackupPrivateKeyFromSecretStorage: () => Promise.resolve(),
    restoreKeyBackup: () => Promise.resolve({ total: 0, imported: 0 }),
    resetEncryption: async (uiaCb: (mk: (a: unknown) => Promise<void>) => Promise<void>) => {
      await uiaCb(() => Promise.resolve());
      crossSigning = true;
      backup = "1";
      secretStorage = false; // setUpSecretStorage re-creates 4S afterwards
    },
  };
  return {
    cryptoApi,
    isCrossSigned: () => crossSigning,
    recordedPassphrase: () => recordedPassphrase,
  };
}

/** A minimal crypto-capable Web client wired to `cryptoApi`, logged in. */
async function signedInCryptoLayer(
  cryptoApi: unknown,
  secretStorage: unknown = {
    getDefaultKeyId: () => Promise.resolve(null),
    getKey: () => Promise.resolve(null),
    checkKey: () => Promise.resolve(false),
  },
  extraClientProps: Record<string, unknown> = {},
): Promise<MatrixDataLayer> {
  const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
  const client = {
    ...extraClientProps,
    loginRequest: () =>
      Promise.resolve({ access_token: "t", user_id: "@alice:agency.gov", device_id: "DEVX" }),
    initRustCrypto: () => Promise.resolve(),
    getCrypto: () => cryptoApi,
    secretStorage,
    startClient: () => Promise.resolve(),
    stopClient: () => undefined,
    clearStores: () => Promise.resolve(),
    logout: () => Promise.resolve({}),
    getRooms: () => [],
    getUserId: () => "@alice:agency.gov",
    getUser: () => null,
    baseUrl: "https://chat.agency.gov",
    on(this: unknown, event: string, handler: (...a: unknown[]) => void) {
      const set = listeners.get(event) ?? new Set<(...a: unknown[]) => void>();
      set.add(handler);
      listeners.set(event, set);
      return this;
    },
    off(this: unknown, event: string, handler: (...a: unknown[]) => void) {
      listeners.get(event)?.delete(handler);
      return this;
    },
  };
  const layer = new WebDataLayer({
    createClient: () => client as unknown as MatrixClient,
    crypto: { persist: false },
  });
  await layer.loginPassword("https://chat.agency.gov", "alice", "pw");
  return layer;
}

/**
 * A crypto-capable Web fake seeded as "account set up server-side, THIS device
 * not cross-signed" (`needsRecovery`), for exercising `restoreEncryption`.
 * `restoreEncryption` decodes the code + imports cross-signing (crossSigning
 * flips true). The code is a real encoded recovery key so `decodeRecoveryKey`
 * accepts it.
 */
function webRestorable(): () => Promise<{ layer: MatrixDataLayer; recoveryKey: string }> {
  return async () => {
    let crossSigning = false;
    const cryptoApi = {
      isCrossSigningReady: () => Promise.resolve(crossSigning),
      // The account IS set up server-side (this device just isn't cross-signed yet).
      userHasCrossSigningKeys: () => Promise.resolve(true),
      isSecretStorageReady: () => Promise.resolve(false),
      getActiveSessionBackupVersion: () => Promise.resolve(crossSigning ? "1" : null),
      getKeyBackupInfo: () => Promise.resolve({ version: "1" }),
      isKeyBackupTrusted: () => Promise.resolve({ trusted: true, matchesDecryptionKey: true }),
      // defaultKeyId non-null → the account HAS secret storage → needsRecovery.
      getSecretStorageStatus: () =>
        Promise.resolve({ ready: false, defaultKeyId: "ss-key", secretStorageKeyValidityMap: {} }),
      bootstrapCrossSigning: () => {
        crossSigning = true;
        return Promise.resolve();
      },
      loadSessionBackupPrivateKeyFromSecretStorage: () => Promise.resolve(),
      restoreKeyBackup: () => Promise.resolve({ total: 0, imported: 0 }),
    };
    // secretStorage drives restoreEncryption's key lookup + local checkKey. The
    // default-key descriptor MUST pass the fail-closed validation (Task 4): a valid
    // AES-HMAC-SHA2 descriptor with a 16-byte IV + 32-byte MAC (base58-only, no
    // passphrase block — the escrow-key restore path).
    const secretStorage = {
      getDefaultKeyId: () => Promise.resolve("ss-key"),
      getKey: () =>
        Promise.resolve([
          "ss-key",
          {
            algorithm: "m.secret_storage.v1.aes-hmac-sha2",
            iv: encodeBase64(new Uint8Array(16)),
            mac: encodeBase64(new Uint8Array(32)),
          },
        ]),
      checkKey: () => Promise.resolve(true),
    };
    const layer = await signedInCryptoLayer(cryptoApi, secretStorage);
    return { layer, recoveryKey: encodeRecoveryKey(new Uint8Array(32)) ?? "" };
  };
}

/** Byte-wise equality for the stateful secret-storage fake's key-identity check. */
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** The 4S secrets a rotation carries to the new key (see the plan's staged algorithm). */
const ROTATION_SECRET_NAMES = [
  "m.cross_signing.master",
  "m.cross_signing.self_signing",
  "m.cross_signing.user_signing",
  "m.megolm_backup.v1",
] as const;

/**
 * A crypto-capable Web fake that models Secret Storage end-to-end — bootstrap
 * populates a default key + the four 4S secrets and caches the key in the engine;
 * `changeRecoveryPassphrase` runs the real staged rotation over it; and restore
 * accepts only the CURRENT default key's base58 (so a rotated-away key is rejected).
 * Drives the passphrase-derived bootstrap AND rotation contract cases on one layer.
 */
function webRotatable(): () => Promise<MatrixDataLayer> {
  return async () => {
    // ── Stateful Secret Storage (per-key ciphertext map, routed through the
    //    engine's captured getSecretStorageKey callback so "verify under the new
    //    key" behaves as in production). ──
    const keys = new Map<string, { info: Record<string, unknown>; bytes: Uint8Array }>();
    const plain = new Map<string, string>();
    const under = new Map<string, Set<string>>();
    let def: string | null = null;
    let keyCounter = 0;
    let genCounter = 0;
    let captured:
      | {
          cacheSecretStorageKey: (id: string, info: object, key: Uint8Array) => void;
          getSecretStorageKey: (
            opts: { keys: Record<string, object> },
            name: string,
          ) => Promise<[string, Uint8Array] | null>;
        }
      | undefined;

    const VALID_IV = encodeBase64(new Uint8Array(16));
    const VALID_MAC = encodeBase64(new Uint8Array(32));
    const infoFor = (): Record<string, unknown> => ({
      algorithm: "m.secret_storage.v1.aes-hmac-sha2",
      iv: VALID_IV,
      mac: VALID_MAC,
      name: "Recovery passphrase",
    });
    const register = (bytes: Uint8Array): string => {
      keyCounter += 1;
      const keyId = `ssk-${String(keyCounter)}`;
      keys.set(keyId, { info: infoFor(), bytes });
      return keyId;
    };

    const secretStorage = {
      getDefaultKeyId: () => Promise.resolve(def),
      setDefaultKeyId: (id: string | null) => {
        def = id;
        return Promise.resolve();
      },
      addKey: (_alg: string, opts: { key: Uint8Array }) => {
        const keyId = register(opts.key);
        const entry = keys.get(keyId);
        return Promise.resolve({ keyId, keyInfo: entry ? entry.info : infoFor() });
      },
      getKey: (keyId?: string | null) => {
        const id = keyId ?? def;
        if (id === null) return Promise.resolve(null);
        const entry = keys.get(id);
        return Promise.resolve(
          entry ? ([id, entry.info] as [string, Record<string, unknown>]) : null,
        );
      },
      checkKey: (key: Uint8Array) => {
        if (def === null) return Promise.resolve(false);
        const entry = keys.get(def);
        return Promise.resolve(entry !== undefined && bytesEqual(entry.bytes, key));
      },
      get: async (name: string): Promise<string | undefined> => {
        const ids = under.get(name);
        if (ids === undefined || ids.size === 0) return undefined;
        const keysArg: Record<string, object> = {};
        for (const id of ids) {
          const entry = keys.get(id);
          if (entry) keysArg[id] = entry.info;
        }
        const chosen = captured
          ? await captured.getSecretStorageKey({ keys: keysArg }, name)
          : null;
        if (chosen === null) throw new Error("no secret storage key available");
        return plain.get(name);
      },
      store: (name: string, secret: string | null, ids?: string[] | null) => {
        const targets = ids && ids.length > 0 ? ids : def !== null ? [def] : [];
        if (secret === null) {
          plain.delete(name);
          under.delete(name);
        } else {
          plain.set(name, secret);
          under.set(name, new Set(targets));
        }
        return Promise.resolve();
      },
      isStored: (name: string) => {
        const ids = under.get(name);
        if (ids === undefined || ids.size === 0) return Promise.resolve(null);
        const result: Record<string, unknown> = {};
        for (const id of ids) {
          const entry = keys.get(id);
          if (entry) result[id] = entry.info;
        }
        return Promise.resolve(result);
      },
    };

    // Distinct 32-byte key material per derivation → distinct base58 escrows so a
    // rotation's new escrow never equals the superseded one.
    const nextGen = (): { privateKey: Uint8Array; encodedPrivateKey: string; keyInfo: object } => {
      genCounter += 1;
      const bytes = new Uint8Array(32).fill(genCounter);
      return { privateKey: bytes, encodedPrivateKey: encodeRecoveryKey(bytes) ?? "", keyInfo: {} };
    };

    // ── CryptoApi: readiness flips as bootstrap runs; bootstrapSecretStorage also
    //    populates the stateful store + caches the key in the engine. ──
    let crossSigning = false;
    let backup: string | null = null;
    let ssReady = false;
    const cryptoApi = {
      isCrossSigningReady: () => Promise.resolve(crossSigning),
      userHasCrossSigningKeys: () => Promise.resolve(crossSigning),
      isSecretStorageReady: () => Promise.resolve(ssReady),
      getActiveSessionBackupVersion: () => Promise.resolve(backup),
      getKeyBackupInfo: () => Promise.resolve(backup !== null ? { version: backup } : null),
      isKeyBackupTrusted: () =>
        Promise.resolve({ trusted: backup !== null, matchesDecryptionKey: backup !== null }),
      bootstrapCrossSigning: async (opts: {
        authUploadDeviceSigningKeys?: (mk: (a: unknown) => Promise<void>) => Promise<void>;
      }) => {
        await opts.authUploadDeviceSigningKeys?.(() => Promise.resolve());
        crossSigning = true;
      },
      bootstrapSecretStorage: async (opts: {
        setupNewKeyBackup?: boolean;
        createSecretStorageKey?: () => Promise<{
          privateKey: Uint8Array;
          encodedPrivateKey?: string;
        }>;
      }) => {
        const gen = await opts.createSecretStorageKey?.();
        if (gen) {
          const keyId = register(gen.privateKey);
          def = keyId;
          for (const name of ROTATION_SECRET_NAMES) {
            plain.set(name, `secret:${name}`);
            under.set(name, new Set([keyId]));
          }
          // Cache the new default key in the engine so a later rotation can read the
          // existing secrets (production caches it during bootstrap/restore).
          captured?.cacheSecretStorageKey(keyId, {}, gen.privateKey);
        }
        ssReady = true;
        if (opts.setupNewKeyBackup === true) backup = "1";
      },
      createRecoveryKeyFromPassphrase: (_passphrase?: string) => Promise.resolve(nextGen()),
      getSecretStorageStatus: () =>
        Promise.resolve({ ready: ssReady, defaultKeyId: def, secretStorageKeyValidityMap: {} }),
      loadSessionBackupPrivateKeyFromSecretStorage: () => Promise.resolve(),
      restoreKeyBackup: () => Promise.resolve({ total: 0, imported: 0 }),
      setDeviceIsolationMode: () => undefined,
    };

    const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
    const client = {
      secretStorage,
      deleteAccountData: () => Promise.resolve(),
      loginRequest: () =>
        Promise.resolve({ access_token: "t", user_id: "@alice:agency.gov", device_id: "DEVX" }),
      initRustCrypto: () => Promise.resolve(),
      getCrypto: () => cryptoApi,
      startClient: () => Promise.resolve(),
      stopClient: () => undefined,
      clearStores: () => Promise.resolve(),
      logout: () => Promise.resolve({}),
      getRooms: () => [],
      getUserId: () => "@alice:agency.gov",
      getUser: () => null,
      baseUrl: "https://chat.agency.gov",
      on(this: unknown, event: string, handler: (...a: unknown[]) => void) {
        const set = listeners.get(event) ?? new Set<(...a: unknown[]) => void>();
        set.add(handler);
        listeners.set(event, set);
        return this;
      },
      off(this: unknown, event: string, handler: (...a: unknown[]) => void) {
        listeners.get(event)?.delete(handler);
        return this;
      },
    };
    const createClient: CreateClientFn = (opts) => {
      if (opts.cryptoCallbacks) {
        captured = opts.cryptoCallbacks as unknown as typeof captured;
      }
      return client as unknown as MatrixClient;
    };
    const layer = new WebDataLayer({ createClient, crypto: { persist: false } });
    await layer.loginPassword("https://chat.agency.gov", "alice", "pw");
    return layer;
  };
}

describeEncryptionContract("InMemoryDataLayer", () => ({
  layer: new InMemoryDataLayer(),
  bootstrappable: () => Promise.resolve(new InMemoryDataLayer({ session: ALICE_SESSION })),
  restorable: () =>
    Promise.resolve({
      layer: new InMemoryDataLayer({
        session: ALICE_SESSION,
        encryption: { available: true, crossSigningReady: false, needsRecovery: true },
      }),
      recoveryKey: "EsAnyNonEmptyKey",
    }),
  // The in-memory fake enforces the strength gate + models rotation — run every case.
  passphraseReady: true,
  rotationReady: true,
}));
describeEncryptionContract("WebDataLayer", () => ({
  layer: new WebDataLayer(),
  // The stateful rotation harness models Secret Storage end-to-end, so it serves
  // BOTH the passphrase-derived bootstrap cases and the staged-rotation cases.
  bootstrappable: webRotatable(),
  restorable: webRestorable(),
  // Task 3 wired the passphrase-derived bootstrap + strength gate; Task 4a wired the
  // staged interruption-safe rotation — so every passphrase + rotation case RUNS.
  passphraseReady: true,
  rotationReady: true,
}));

// Own-devices (listOwnDevices / signOutDevice) parity across both layers
// (E2EE, M5 slice 6).

/**
 * Devices harness for the Web layer: a bootstrappable crypto fake whose client
 * also serves a mutable device list (getDevices) guarded by the UIA
 * delete-device dance (bare attempt → 401 challenge → password retry).
 */
function webListable(): (others: SeededDevice[]) => Promise<MatrixDataLayer> {
  return async (others) => {
    const store = new Map<string, SeededDevice>([["DEVX", { deviceId: "DEVX" }]]);
    for (const d of others) store.set(d.deviceId, d);
    const { cryptoApi, isCrossSigned } = makeBootstrappableCryptoApi();
    const devicesCryptoApi = {
      ...cryptoApi,
      getDeviceVerificationStatus: (_userId: string, deviceId: string) => {
        // The current device's verdict tracks bootstrap (cross-signing signs it);
        // seeded devices report their seeded verdict (null = unknown to crypto).
        if (deviceId === "DEVX") return Promise.resolve({ crossSigningVerified: isCrossSigned() });
        const seeded = store.get(deviceId)?.verified;
        return Promise.resolve(seeded == null ? null : { crossSigningVerified: seeded });
      },
    };
    const extraClientProps = {
      getDevices: () =>
        Promise.resolve({
          devices: [...store.values()].map((d) => ({
            device_id: d.deviceId,
            ...(d.displayName !== undefined ? { display_name: d.displayName } : {}),
            ...(d.lastSeenTs !== undefined ? { last_seen_ts: d.lastSeenTs } : {}),
            ...(d.lastSeenIp !== undefined ? { last_seen_ip: d.lastSeenIp } : {}),
          })),
        }),
      deleteDevice: (deviceId: string, auth?: { password?: string }) => {
        if (auth === undefined) {
          // Real-server shape: the bare attempt 401s with the UIA session id.
          const challenge = new Error("UIA required") as Error & {
            httpStatus: number;
            data: { session: string };
          };
          challenge.httpStatus = 401;
          challenge.data = { session: "uia-1" };
          return Promise.reject(challenge);
        }
        store.delete(deviceId);
        return Promise.resolve({});
      },
      deleteMultipleDevices: (deviceIds: string[], auth?: { password?: string }) => {
        if (auth === undefined) {
          // Same UIA shape as deleteDevice: bare attempt 401s with the session id.
          const challenge = new Error("UIA required") as Error & {
            httpStatus: number;
            data: { session: string };
          };
          challenge.httpStatus = 401;
          challenge.data = { session: "uia-1" };
          return Promise.reject(challenge);
        }
        for (const id of deviceIds) store.delete(id);
        return Promise.resolve({});
      },
    };
    return signedInCryptoLayer(devicesCryptoApi, undefined, extraClientProps);
  };
}

describeDevicesContract("InMemoryDataLayer", () => ({
  layer: new InMemoryDataLayer(),
  listable: (others) =>
    Promise.resolve(new InMemoryDataLayer({ session: ALICE_SESSION, devices: others })),
}));
describeDevicesContract("WebDataLayer", () => ({
  layer: new WebDataLayer(),
  listable: webListable(),
}));

describeSsoStartContract("InMemoryDataLayer", () => new InMemoryDataLayer());
describeSsoStartContract("WebDataLayer", () => new WebDataLayer());

// Server admin (isServerAdmin / listUsers / deactivateUser / resetUserPassword)
// parity across both layers (M8, authority model A).

/** A Web fake whose /_synapse/admin surface is a mutable user store. */
function webServerAdminLayer(
  isAdmin: boolean,
): (unjoinedRoomId?: string) => Promise<MatrixDataLayer> {
  return async (unjoinedRoomId?: string) => {
    const users = new Map<
      string,
      { name: string; displayname: string; admin: boolean; deactivated: boolean }
    >([
      [
        "@alice:agency.gov",
        { name: "@alice:agency.gov", displayname: "Alice", admin: isAdmin, deactivated: false },
      ],
      [
        "@target:agency.gov",
        { name: "@target:agency.gov", displayname: "Target", admin: false, deactivated: false },
      ],
    ]);
    const forbidden = () =>
      Object.assign(new Error("[403] M_FORBIDDEN: not an admin"), {
        httpStatus: 403,
        errcode: "M_FORBIDDEN",
      });
    const rooms = new Map<string, { room_id: string; name: string; joined_members: number }>(
      unjoinedRoomId === undefined
        ? []
        : [[unjoinedRoomId, { room_id: unjoinedRoomId, name: "Unjoined", joined_members: 3 }]],
    );
    const http = {
      authedRequest: (
        _method: string,
        path: string,
        _query: unknown,
        _body: unknown,
        opts: { prefix?: string },
      ) => {
        if (opts.prefix !== "/_synapse/admin") throw new Error(`unexpected prefix for ${path}`);
        if (!isAdmin) return Promise.reject(forbidden());
        if (path === "/v2/users") return Promise.resolve({ users: [...users.values()] });
        if (path.startsWith("/v2/users/")) {
          const userId = decodeURIComponent(path.slice("/v2/users/".length));
          if (_method === "GET") {
            const user = users.get(userId);
            return user
              ? Promise.resolve(user)
              : Promise.reject(
                  Object.assign(new Error("[404] M_NOT_FOUND"), {
                    httpStatus: 404,
                    errcode: "M_NOT_FOUND",
                  }),
                );
          }
          // PUT — createUser upserts a NEW account; updateAdminUser patches an
          // existing one. Merge the present fields over what's there so both are
          // reflected in listUsers (an empty-string displayname clears it).
          const body = _body as
            | { displayname?: string; admin?: boolean; avatar_url?: string }
            | undefined;
          const existing = users.get(userId);
          users.set(userId, {
            name: userId,
            displayname: body?.displayname ?? existing?.displayname ?? "",
            admin: body?.admin ?? existing?.admin ?? false,
            deactivated: existing?.deactivated ?? false,
          });
          return Promise.resolve({});
        }
        if (path === "/v1/rooms") return Promise.resolve({ rooms: [...rooms.values()] });
        if (path.startsWith("/v1/rooms/")) {
          const roomId = decodeURIComponent(path.slice("/v1/rooms/".length));
          if (!rooms.delete(roomId)) {
            return Promise.reject(
              Object.assign(new Error("[404] M_NOT_FOUND"), {
                httpStatus: 404,
                errcode: "M_NOT_FOUND",
              }),
            );
          }
          return Promise.resolve({});
        }
        if (path.startsWith("/v1/deactivate/")) {
          const userId = decodeURIComponent(path.slice("/v1/deactivate/".length));
          const user = users.get(userId);
          if (user) users.set(userId, { ...user, deactivated: true });
          return Promise.resolve({});
        }
        if (path.startsWith("/v1/reset_password/")) return Promise.resolve({});
        return Promise.reject(new Error(`unexpected admin path: ${path}`));
      },
    };
    return signedInCryptoLayer({}, undefined, { http });
  };
}

describeServerAdminContract("InMemoryDataLayer", () => ({
  layer: new InMemoryDataLayer(),
  nonAdmin: () => Promise.resolve(new InMemoryDataLayer({ session: ALICE_SESSION })),
  admin: (otherUserId, unjoinedRoomId) =>
    Promise.resolve({
      layer: new InMemoryDataLayer({
        session: ALICE_SESSION,
        serverAdmin: true,
        adminRooms:
          unjoinedRoomId === undefined
            ? []
            : [
                {
                  roomId: unjoinedRoomId,
                  name: "Unjoined",
                  joinedMembers: 3,
                  encrypted: false,
                  isPublic: false,
                  isSpace: false,
                  creator: null,
                },
              ],
        adminUsers: [
          {
            userId: ALICE_SESSION.userId,
            displayName: "Alice",
            isServerAdmin: true,
            deactivated: false,
          },
          { userId: otherUserId, displayName: "Target", isServerAdmin: false, deactivated: false },
        ],
      }),
      ownUserId: ALICE_SESSION.userId,
    }),
}));
describeServerAdminContract("WebDataLayer", () => ({
  layer: new WebDataLayer(),
  nonAdmin: webServerAdminLayer(false),
  admin: async (_otherUserId, unjoinedRoomId) => ({
    layer: await webServerAdminLayer(true)(unjoinedRoomId),
    ownUserId: "@alice:agency.gov",
  }),
}));
