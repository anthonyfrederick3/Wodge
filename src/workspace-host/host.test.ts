import { describe, it, expect, vi } from "vitest";
import { WORKSPACE_BRIDGE_VERSION, parseHostMessage } from "@chat/contracts/workspace/bridge";
import type { HostToAppMessage } from "@chat/contracts/workspace/bridge";
import { createWorkspaceHost, type CryptPadConfig } from "./host";

const V = WORKSPACE_BRIDGE_VERSION;
const APP_ORIGIN = "https://app.example.org";
const SOURCE = { name: "app-parent" };
const SAVE_BYTES = new Uint8Array([9, 8, 7]);

function setup() {
  const posted: HostToAppMessage[] = [];
  const cryptPadCalls: { containerId: string; config: CryptPadConfig }[] = [];
  let handler: ((event: MessageEvent) => void) | null = null;
  let unsubscribed = false;

  createWorkspaceHost({
    cryptPadApi: (containerId, config) => cryptPadCalls.push({ containerId, config }),
    postToApp: (m) => posted.push(m),
    appOrigin: APP_ORIGIN,
    appSource: SOURCE,
    containerId: "editor",
    createObjectURL: () => "blob:fake-url",
    readBlob: () => Promise.resolve(SAVE_BYTES),
    subscribe: (h) => {
      handler = h;
      return () => {
        unsubscribed = true;
      };
    },
  });

  const dispatch = (data: unknown, over: { origin?: string; source?: unknown } = {}) => {
    handler?.({
      data,
      origin: over.origin ?? APP_ORIGIN,
      source: "source" in over ? over.source : SOURCE,
    } as MessageEvent);
  };

  return {
    posted,
    cryptPadCalls,
    dispatch,
    get unsubscribed() {
      return unsubscribed;
    },
  };
}

const openMsg = (over: Record<string, unknown> = {}) => ({
  type: "workspace.open",
  version: V,
  padId: "p1",
  kind: "doc",
  title: "Notes",
  content: new Uint8Array([1, 2, 3]),
  key: "sess-k",
  ...over,
});

describe("createWorkspaceHost", () => {
  it("announces ready on init", () => {
    const { posted } = setup();
    expect(posted).toContainEqual({ type: "workspace.ready", version: V });
  });

  it("mounts the editor on open with the mapped app + object URL", () => {
    const { cryptPadCalls, dispatch } = setup();
    dispatch(openMsg());
    expect(cryptPadCalls).toHaveLength(1);
    const { containerId, config } = cryptPadCalls[0]!;
    expect(containerId).toBe("editor");
    expect(config.document.url).toBe("blob:fake-url");
    expect(config.document.key).toBe("sess-k");
    expect(config.document.title).toBe("Notes");
    // doc → the OnlyOffice word processor.
    expect(config.documentType).toBe("doc");
    expect(config.document.fileType).toBe("docx");
  });

  // A new document has NO body, and that is not the same as a zero-byte one: an
  // empty .docx is not a document OnlyOffice can open, and the editor hangs at
  // "syncing changes, please wait" forever. Omitting the url takes CryptPad's own
  // fallback and starts the editor blank.
  it("omits document.url entirely for a NEW document rather than passing an empty blob", () => {
    const { cryptPadCalls, dispatch } = setup();
    dispatch(openMsg({ content: null, key: null }));
    expect(cryptPadCalls[0]!.config.document).not.toHaveProperty("url");
  });

  it("omits document.url for zero-length content too", () => {
    const { cryptPadCalls, dispatch } = setup();
    dispatch(openMsg({ content: new Uint8Array(), key: null }));
    expect(cryptPadCalls[0]!.config.document).not.toHaveProperty("url");
  });

  it("DOES pass a url once the document has bytes", () => {
    const { cryptPadCalls, dispatch } = setup();
    dispatch(openMsg({ content: new Uint8Array([1, 2, 3]) }));
    expect(cryptPadCalls[0]!.config.document.url).toBe("blob:fake-url");
  });

  it("omits the key for a NEW pad so CryptPad generates one", () => {
    const { cryptPadCalls, dispatch } = setup();
    dispatch(openMsg({ content: null, key: null }));
    expect(cryptPadCalls[0]!.config.document).not.toHaveProperty("key");
  });

  it("relays a generated key but DEFERS CryptPad's callback until the app's useKey", () => {
    const { posted, cryptPadCalls, dispatch } = setup();
    dispatch(openMsg({ content: null, key: null }));
    const accept = vi.fn();
    cryptPadCalls[0]!.config.events.onNewKey({ old: null, new: "gen-key" }, accept);
    expect(posted).toContainEqual({
      type: "workspace.newKey",
      version: V,
      padId: "p1",
      key: "gen-key",
      old: null,
      new: "gen-key",
    });
    // Deferred: the acknowledged handshake holds CryptPad's callback until the app
    // reconciles a concurrent creator's key — accepting "gen-key" immediately is exactly
    // the split-session bug this fixes.
    expect(accept).not.toHaveBeenCalled();

    // A useKey for a DIFFERENT pad must not release it.
    dispatch({ type: "workspace.useKey", version: V, padId: "other", key: "nope" });
    expect(accept).not.toHaveBeenCalled();

    // The app's reconciled answer releases the callback with the CANONICAL key.
    dispatch({ type: "workspace.useKey", version: V, padId: "p1", key: "canonical" });
    expect(accept).toHaveBeenCalledExactlyOnceWith("canonical");
  });

  it("normalizes CryptPad's `undefined` old key to null so the app's parser accepts newKey", () => {
    // REGRESSION (live CryptPad): cryptpad-api.js calls onNewKey with `old: undefined` on a
    // FIRST creation — there is no prior session key and the config seeds no document.key.
    // Relaying `undefined` verbatim makes `parseHostMessage` DROP the whole newKey (its `old`
    // fails isNullOrStr), so WorkspaceSurface never delivers it, the app never replies useKey,
    // and CryptPad hangs at "Loading…" forever. The host must normalize `undefined → null`.
    const { posted, cryptPadCalls, dispatch } = setup();
    dispatch(openMsg({ content: null, key: null }));
    // The `undefined` here is the whole point — it is exactly what the live editor passes and
    // what the earlier `old: null` test could never catch.
    cryptPadCalls[0]!.config.events.onNewKey({ old: undefined, new: "gen-key" }, vi.fn());

    const newKey = posted.find((m) => m.type === "workspace.newKey");
    expect(newKey).toEqual({
      type: "workspace.newKey",
      version: V,
      padId: "p1",
      key: "gen-key",
      old: null,
      new: "gen-key",
    });
    // The real end-to-end guarantee: the app's untrusted-input parser ACCEPTS it, so the
    // message actually reaches the client instead of being silently dropped.
    expect(parseHostMessage(newKey)).not.toBeNull();
  });

  it("relays a save's bytes for the open pad and acks CryptPad", async () => {
    const { posted, cryptPadCalls, dispatch } = setup();
    dispatch(openMsg());
    const ack = vi.fn();
    cryptPadCalls[0]!.config.events.onSave(new Blob(["x"]), ack);
    await vi.waitFor(() => {
      expect(posted.some((m) => m.type === "workspace.save")).toBe(true);
    });
    expect(posted).toContainEqual({
      type: "workspace.save",
      version: V,
      padId: "p1",
      content: SAVE_BYTES,
    });
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it("relays a CryptPad error stamped with the current pad", () => {
    const { posted, cryptPadCalls, dispatch } = setup();
    dispatch(openMsg());
    cryptPadCalls[0]!.config.events.onError(new Error("boom"));
    expect(posted.some((m) => m.type === "workspace.error" && m.padId === "p1")).toBe(true);
  });

  it("ignores a message from the wrong origin or frame, and malformed data", () => {
    const { cryptPadCalls, dispatch } = setup();
    dispatch(openMsg(), { origin: "https://evil.example" });
    dispatch(openMsg(), { source: { name: "other-frame" } });
    dispatch({ type: "workspace.open", version: V }); // malformed (missing fields)
    dispatch({ type: "nope", version: V });
    expect(cryptPadCalls).toHaveLength(0);
  });

  it("detaches its listener on destroy", () => {
    const posted: HostToAppMessage[] = [];
    let handler: ((event: MessageEvent) => void) | null = null;
    let unsubscribed = false;
    const host = createWorkspaceHost({
      cryptPadApi: () => undefined,
      postToApp: (m) => posted.push(m),
      appOrigin: APP_ORIGIN,
      appSource: SOURCE,
      containerId: "editor",
      createObjectURL: () => "blob:x",
      readBlob: () => Promise.resolve(SAVE_BYTES),
      subscribe: (h) => {
        handler = h;
        return () => {
          unsubscribed = true;
        };
      },
    });
    expect(handler).not.toBeNull();
    host.destroy();
    expect(unsubscribed).toBe(true);
  });
});
