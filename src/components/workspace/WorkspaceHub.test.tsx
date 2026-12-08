import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WorkspaceHub } from "./WorkspaceHub";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";

/**
 * The workspace hub — one corpus, not a room's contents.
 *
 * What is worth asserting here is the consequence of documents being user-owned:
 * the list is "mine and shared with me" with no room in sight, opening one
 * re-authorises at the gateway rather than trusting the listing, and an archived
 * document leaves the list without being deleted.
 */

const SESSION = { userId: "@owner:agency.gov", deviceId: "D", homeserver: "http://hs" };

const layerWithSession = () => new InMemoryDataLayer({ session: SESSION as never });

const renderHub = (layer: InMemoryDataLayer) =>
  renderWithProviders(<WorkspaceHub workspaceOrigin="https://cryptpad.test" />, {
    dataLayer: layer,
  });

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("listing the corpus", () => {
  it("invites the first document when there are none", async () => {
    renderHub(layerWithSession());
    expect(await screen.findByText(/No documents yet/)).toBeInTheDocument();
  });

  it("lists documents by title", async () => {
    const layer = layerWithSession();
    await layer.createWorkspaceDoc("doc", "Q3 Plan", "sk-1");
    await layer.createWorkspaceDoc("sheet", "Budget", "sk-2");
    renderHub(layer);

    expect(await screen.findByText("Q3 Plan")).toBeInTheDocument();
    expect(screen.getByText("Budget")).toBeInTheDocument();
  });

  it("shows a document shared with me alongside my own, with no room involved", async () => {
    // The whole point of the tier: a document someone else owns appears in the SAME
    // list, because it is a user-owned object rather than an artifact of a room I
    // would first have to join.
    const layer = layerWithSession();
    await layer.createWorkspaceDoc("doc", "My plan", "sk");
    const theirs = await layer.createWorkspaceDoc("doc", "Ana's brief", "sk");
    await layer.grantWorkspaceAccess(theirs.docId, { kind: "user", value: SESSION.userId }, "view");
    // Re-own it: the fake grades a doc I own as `edit` before consulting the ACL,
    // so the shared path is only exercised once the owner is somebody else.
    vi.spyOn(layer, "listWorkspaceDocs").mockResolvedValue([
      { ...theirs, owner: "@ana:agency.gov" },
      { ...theirs, docId: "mine-1", title: "My plan", owner: SESSION.userId },
    ]);
    renderHub(layer);

    expect(await screen.findByText("Ana's brief")).toBeInTheDocument();
    expect(screen.getByText("My plan")).toBeInTheDocument();
  });

  it("leaves an archived document out of the list without deleting it", async () => {
    const layer = layerWithSession();
    const doc = await layer.createWorkspaceDoc("doc", "Old plan", "sk");
    await layer.setWorkspaceDocLifecycle(doc.docId, "archived");
    renderHub(layer);

    expect(await screen.findByText(/No documents yet/)).toBeInTheDocument();
    expect(screen.queryByText("Old plan")).not.toBeInTheDocument();
    await expect(layer.openWorkspaceDoc(doc.docId)).resolves.toBeDefined();
  });

  it("names an untitled document rather than rendering a blank row", async () => {
    const layer = layerWithSession();
    const doc = await layer.createWorkspaceDoc("doc", "placeholder", "sk");
    vi.spyOn(layer, "listWorkspaceDocs").mockResolvedValue([{ ...doc, title: "" }]);
    renderHub(layer);

    expect(await screen.findByText("Untitled document")).toBeInTheDocument();
  });

  it("surfaces a listing failure instead of an empty corpus", async () => {
    // An unreachable gateway must NOT read as "you have no documents". That is the
    // same failure-is-not-a-denial rule the gateway client keeps, at the surface a
    // user actually reads: an empty-state invitation to create their first document
    // is a claim about their corpus, and a fetch that never landed cannot make it.
    const layer = layerWithSession();
    vi.spyOn(layer, "listWorkspaceDocs").mockRejectedValue(new Error("gateway unreachable"));
    renderHub(layer);

    expect(await screen.findByRole("alert")).toHaveTextContent("gateway unreachable");
    expect(screen.queryByText(/No documents yet/)).not.toBeInTheDocument();
  });
});

describe("opening a document", () => {
  it("re-authorises at the gateway rather than trusting the listing", async () => {
    // The capability the editor renders is resolved NOW, for this caller — the
    // listing is a hint about what exists, never a grant.
    const layer = layerWithSession();
    const doc = await layer.createWorkspaceDoc("doc", "Q3 Plan", "sk-1");
    const open = vi.spyOn(layer, "openWorkspaceDoc");
    renderHub(layer);

    await userEvent.setup().click(await screen.findByText("Q3 Plan"));

    await waitFor(() => {
      expect(open).toHaveBeenCalledWith(doc.docId);
    });
  });

  it("mounts the editor surface for the document that was opened", async () => {
    const layer = layerWithSession();
    await layer.createWorkspaceDoc("doc", "Q3 Plan", "sk-1");
    renderHub(layer);

    await userEvent.setup().click(await screen.findByText("Q3 Plan"));

    const frame = await screen.findByTitle("Q3 Plan");
    expect(frame.getAttribute("src")).toContain("/workspace-host.html");
  });

  it("reports a refusal instead of opening an empty editor", async () => {
    const layer = layerWithSession();
    await layer.createWorkspaceDoc("doc", "Q3 Plan", "sk-1");
    vi.spyOn(layer, "openWorkspaceDoc").mockRejectedValue(
      new Error("You don't have access to this document"),
    );
    renderHub(layer);

    await userEvent.setup().click(await screen.findByText("Q3 Plan"));

    expect(await screen.findByRole("alert")).toHaveTextContent(/don't have access/);
    expect(screen.queryByTitle("Q3 Plan")).not.toBeInTheDocument();
  });
});

describe("creating a document", () => {
  it("creates one and opens it straight away", async () => {
    const layer = layerWithSession();
    const create = vi.spyOn(layer, "createWorkspaceDoc");
    renderHub(layer);
    await screen.findByText(/No documents yet/);

    await userEvent.setup().click(screen.getByRole("button", { name: /New document/ }));

    await waitFor(() => {
      expect(create).toHaveBeenCalledWith("doc", "Untitled document", "");
    });
    expect(await screen.findByTitle("Untitled document")).toBeInTheDocument();
  });

  it("reports a failed create rather than leaving the button silent", async () => {
    const layer = layerWithSession();
    vi.spyOn(layer, "createWorkspaceDoc").mockRejectedValue(new Error("gateway unreachable"));
    renderHub(layer);
    await screen.findByText(/No documents yet/);

    await userEvent.setup().click(screen.getByRole("button", { name: /New document/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent("gateway unreachable");
  });
});

describe("sharing from the list", () => {
  it("opens the share dialog for the row it was pressed on", async () => {
    const layer = layerWithSession();
    await layer.createWorkspaceDoc("doc", "Q3 Plan", "sk-1");
    renderHub(layer);
    await screen.findByText("Q3 Plan");

    await userEvent.setup().click(screen.getByRole("button", { name: "Share" }));

    expect(await screen.findByRole("dialog", { name: "Share Q3 Plan" })).toBeInTheDocument();
  });

  it("closes the dialog again without opening the document", async () => {
    const layer = layerWithSession();
    await layer.createWorkspaceDoc("doc", "Q3 Plan", "sk-1");
    renderHub(layer);
    await screen.findByText("Q3 Plan");

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Share" }));
    await screen.findByRole("dialog", { name: "Share Q3 Plan" });
    await user.click(screen.getByRole("button", { name: "Close" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(screen.queryByTitle("Q3 Plan")).not.toBeInTheDocument();
  });
});
