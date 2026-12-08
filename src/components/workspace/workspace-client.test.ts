import { describe, it, expect, vi } from "vitest";
import { WORKSPACE_BRIDGE_VERSION } from "@chat/contracts/workspace/bridge";
import { createWorkspaceClient, type WorkspaceDocState } from "./workspace-client";

const doc = (over: Partial<WorkspaceDocState> = {}): WorkspaceDocState => ({
  docId: "doc-1",
  kind: "doc",
  title: "Plan",
  sessionKey: null,
  content: null,
  capability: "edit",
  ...over,
});

const deps = (over: Partial<Parameters<typeof createWorkspaceClient>[1]> = {}) => {
  const posted: unknown[] = [];
  const errors: string[] = [];
  return {
    posted,
    errors,
    deps: {
      saveContent: vi.fn((): Promise<void> => Promise.resolve()),
      registerSessionKey: vi.fn((key: string): Promise<string> => Promise.resolve(key)),
      postToHost: (m: unknown) => posted.push(m),
      onError: (m: string) => errors.push(m),
      ...over,
    },
  };
};

const ready = { type: "workspace.ready", version: WORKSPACE_BRIDGE_VERSION } as const;

describe("createWorkspaceClient", () => {
  it("sends content and key on ready", async () => {
    const d = deps();
    const c = createWorkspaceClient(
      doc({ sessionKey: "k1", content: new Uint8Array([1]) }),
      d.deps,
    );
    await c.handle(ready);
    expect(d.posted).toHaveLength(1);
    expect(d.posted[0]).toMatchObject({ type: "workspace.open", key: "k1", title: "Plan" });
  });

  it("sends a null key for a new document so CryptPad generates one", async () => {
    const d = deps();
    const c = createWorkspaceClient(doc({ sessionKey: "" }), d.deps);
    await c.handle(ready);
    // `content` is the seeded blank template, not null — see "blank document
    // seeding" below. The key is what this test is about.
    expect(d.posted[0]).toMatchObject({ key: null });
  });

  it("registers a generated key and adopts it", async () => {
    const d = deps();
    const c = createWorkspaceClient(doc(), d.deps);
    await c.handle({
      type: "workspace.newKey",
      version: WORKSPACE_BRIDGE_VERSION,
      padId: "doc-1",
      key: "gen-1",
      old: null,
      new: null,
    });
    expect(d.deps.registerSessionKey).toHaveBeenCalledWith("gen-1", null);
    expect(c.state.sessionKey).toBe("gen-1");
    expect(d.posted[0]).toMatchObject({ type: "workspace.useKey", key: "gen-1" });
  });

  // Two clients cold-open at once; the loser must adopt the winner's key.
  it("adopts the key already in force when another client won the race", async () => {
    const d = deps({
      registerSessionKey: vi.fn((): Promise<string> => Promise.resolve("winner-key")),
    });
    const c = createWorkspaceClient(doc(), d.deps);
    await c.handle({
      type: "workspace.newKey",
      version: WORKSPACE_BRIDGE_VERSION,
      padId: "doc-1",
      key: "mine",
      old: null,
      new: null,
    });
    expect(c.state.sessionKey).toBe("winner-key");
    expect(d.posted[0]).toMatchObject({ key: "winner-key" });
  });

  // The host holds CryptPad's callback for our reply; a failure must not hang the editor.
  it("still replies with a key when registration fails", async () => {
    const d = deps({
      registerSessionKey: vi.fn((): Promise<string> => Promise.reject(new Error("gateway down"))),
    });
    const c = createWorkspaceClient(doc(), d.deps);
    await c.handle({
      type: "workspace.newKey",
      version: WORKSPACE_BRIDGE_VERSION,
      padId: "doc-1",
      key: "mine",
      old: null,
      new: null,
    });
    expect(d.errors).toContain("gateway down");
    expect(d.posted[0]).toMatchObject({ type: "workspace.useKey", key: "mine" });
  });

  it("writes edited bytes back on save", async () => {
    const d = deps();
    const c = createWorkspaceClient(doc(), d.deps);
    const bytes = new Uint8Array([9, 9]);
    await c.handle({
      type: "workspace.save",
      version: WORKSPACE_BRIDGE_VERSION,
      padId: "doc-1",
      content: bytes,
    });
    expect(d.deps.saveContent).toHaveBeenCalledWith(bytes);
    expect(c.state.content).toBe(bytes);
  });

  // The bridge is a trust boundary; refuse locally rather than relying on the 403.
  it("refuses a save from a view-only session without calling the data layer", async () => {
    const d = deps();
    const c = createWorkspaceClient(doc({ capability: "view" }), d.deps);
    await c.handle({
      type: "workspace.save",
      version: WORKSPACE_BRIDGE_VERSION,
      padId: "doc-1",
      content: new Uint8Array([1]),
    });
    expect(d.deps.saveContent).not.toHaveBeenCalled();
    expect(d.errors[0]).toMatch(/permission/i);
  });

  it("surfaces a save failure rather than throwing", async () => {
    const d = deps({
      saveContent: vi.fn((): Promise<void> => Promise.reject(new Error("forbidden"))),
    });
    const c = createWorkspaceClient(doc(), d.deps);
    await c.handle({
      type: "workspace.save",
      version: WORKSPACE_BRIDGE_VERSION,
      padId: "doc-1",
      content: new Uint8Array([1]),
    });
    expect(d.errors).toContain("forbidden");
  });

  it("surfaces a host error", async () => {
    const d = deps();
    const c = createWorkspaceClient(doc(), d.deps);
    await c.handle({
      type: "workspace.error",
      version: WORKSPACE_BRIDGE_VERSION,
      padId: "doc-1",
      message: "editor blew up",
    });
    expect(d.errors).toContain("editor blew up");
  });
});

describe("blank document seeding", () => {
  // The Integration API requires document.url, and an empty .docx is not a document
  // — the editor hangs at "syncing changes" forever. A new document is seeded with
  // a minimal valid file of the right format instead.
  it("seeds a new doc with a valid empty docx rather than nothing", async () => {
    const d = deps();
    const c = createWorkspaceClient(doc({ content: null }), d.deps);
    await c.handle(ready);
    const open = d.posted[0] as { content: Uint8Array | null };
    expect(open.content).not.toBeNull();
    // A .docx is a zip; every zip starts "PK".
    expect(Array.from(open.content!.slice(0, 2))).toEqual([0x50, 0x4b]);
  });

  it("seeds a new sheet with a valid empty xlsx", async () => {
    const d = deps();
    const c = createWorkspaceClient(doc({ kind: "sheet", content: null }), d.deps);
    await c.handle(ready);
    const open = d.posted[0] as { content: Uint8Array | null };
    expect(Array.from(open.content!.slice(0, 2))).toEqual([0x50, 0x4b]);
  });

  it("never seeds over real content", async () => {
    const d = deps();
    const existing = new Uint8Array([9, 9, 9]);
    const c = createWorkspaceClient(doc({ content: existing }), d.deps);
    await c.handle(ready);
    expect((d.posted[0] as { content: Uint8Array }).content).toBe(existing);
  });

  it("leaves formats that need no template alone", async () => {
    const d = deps();
    const c = createWorkspaceClient(doc({ kind: "form", content: null }), d.deps);
    await c.handle(ready);
    expect((d.posted[0] as { content: Uint8Array | null }).content).toBeNull();
  });
});
