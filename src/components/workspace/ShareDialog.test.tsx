import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WorkspaceDocDTO } from "@chat/contracts/dtos/rooms";
import { ShareDialog } from "./ShareDialog";
import { DataLayerContext } from "../../data/data-layer-context";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";

/**
 * The share dialog, against the in-memory layer's copy of the gateway's rules.
 *
 * The interesting assertions are the refusals. A principal that cannot be valid is
 * rejected HERE, before a round trip, using the same parser the gateway uses — and
 * a share token is rendered exactly once, because only its hash is ever stored.
 */

const SESSION = { userId: "@owner:agency.gov", deviceId: "D", homeserver: "http://hs" };
const noop = (): void => undefined;

const layerWithDoc = async (): Promise<{ layer: InMemoryDataLayer; doc: WorkspaceDocDTO }> => {
  const layer = new InMemoryDataLayer({ session: SESSION as never });
  const doc = await layer.createWorkspaceDoc("doc", "Q3 Plan", "sk-1");
  return { layer, doc };
};

const renderDialog = (layer: InMemoryDataLayer, doc: WorkspaceDocDTO, onClose = noop) =>
  render(
    <DataLayerContext.Provider value={layer}>
      <ShareDialog doc={doc} onClose={onClose} />
    </DataLayerContext.Provider>,
  );

/** Picks the audience, fills the value when the kind takes one, and shares. */
const shareWith = async (kind: string, value?: string) => {
  const user = userEvent.setup();
  await user.selectOptions(screen.getByLabelText("Share with"), kind);
  if (value !== undefined) await user.type(screen.getByLabelText("Who to share with"), value);
  await user.click(screen.getByRole("button", { name: "Share" }));
};

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("who a document is shared with", () => {
  it("lists the entries the layer returns", async () => {
    const { layer, doc } = await layerWithDoc();
    await layer.grantWorkspaceAccess(doc.docId, { kind: "user", value: "@ana:agency.gov" }, "edit");
    renderDialog(layer, doc);

    expect(await screen.findByText("@ana:agency.gov")).toBeInTheDocument();
    expect(screen.getByText("can edit")).toBeInTheDocument();
  });

  it("says so plainly when it is shared with nobody", async () => {
    const { layer, doc } = await layerWithDoc();
    renderDialog(layer, doc);
    expect(await screen.findByText("Not shared with anyone yet.")).toBeInTheDocument();
  });

  it("names a link row by what it is, never by its stored hash", async () => {
    // The row holds a hash. Rendering it would show the user a meaningless string
    // AND put the stored secret material on screen.
    const { layer, doc } = await layerWithDoc();
    const granted = await layer.grantWorkspaceAccess(
      doc.docId,
      { kind: "link", value: "" },
      "view",
    );
    renderDialog(layer, doc);

    expect(await screen.findByText("Anyone with the link")).toBeInTheDocument();
    expect(screen.queryByText(/^h:/)).not.toBeInTheDocument();
    expect(granted.shareToken).toBeDefined();
  });

  it("surfaces a failure to load the list", async () => {
    const { layer, doc } = await layerWithDoc();
    vi.spyOn(layer, "listWorkspaceAcl").mockRejectedValue(new Error("gateway unreachable"));
    renderDialog(layer, doc);
    expect(await screen.findByRole("alert")).toHaveTextContent("gateway unreachable");
  });

  it("falls back to a placeholder title in its heading", async () => {
    const { layer } = await layerWithDoc();
    const untitled = await layer.createWorkspaceDoc("doc", "placeholder", "sk");
    renderDialog(layer, { ...untitled, title: "" });
    expect(await screen.findByText(/Untitled document/)).toBeInTheDocument();
  });
});

describe("refusing a principal that cannot be valid", () => {
  it("rejects a malformed user id without a round trip", async () => {
    const { layer, doc } = await layerWithDoc();
    const grant = vi.spyOn(layer, "grantWorkspaceAccess");
    renderDialog(layer, doc);
    await screen.findByText("Not shared with anyone yet.");

    await shareWith("user", "ana");

    expect(await screen.findByRole("alert")).toHaveTextContent(/valid user/);
    expect(grant).not.toHaveBeenCalled();
  });

  it("tells the user a GROUP needs its id, not its name", async () => {
    // Group names are mutable; an identifier used in authorization must not be.
    // The gateway refuses this too — the dialog only saves the round trip.
    const { layer, doc } = await layerWithDoc();
    const grant = vi.spyOn(layer, "grantWorkspaceAccess");
    renderDialog(layer, doc);
    await screen.findByText("Not shared with anyone yet.");

    await shareWith("idp-group", "Engineering");

    expect(await screen.findByRole("alert")).toHaveTextContent(/id, not its name/);
    expect(grant).not.toHaveBeenCalled();
  });

  it("surfaces a refusal that only the gateway could make", async () => {
    const { layer, doc } = await layerWithDoc();
    vi.spyOn(layer, "grantWorkspaceAccess").mockRejectedValue(
      new Error("Only the owner can share this document"),
    );
    renderDialog(layer, doc);
    await screen.findByText("Not shared with anyone yet.");

    await shareWith("user", "@ana:agency.gov");

    expect(await screen.findByRole("alert")).toHaveTextContent(/Only the owner/);
  });
});

describe("sharing", () => {
  it("grants to a person and shows the new row", async () => {
    const { layer, doc } = await layerWithDoc();
    renderDialog(layer, doc);
    await screen.findByText("Not shared with anyone yet.");

    await shareWith("user", "@ana:agency.gov");

    expect(await screen.findByText("@ana:agency.gov")).toBeInTheDocument();
    expect(screen.getByText("can view")).toBeInTheDocument();
  });

  it("clears the input after a successful grant", async () => {
    const { layer, doc } = await layerWithDoc();
    renderDialog(layer, doc);
    await screen.findByText("Not shared with anyone yet.");

    await shareWith("user", "@ana:agency.gov");

    await waitFor(() => {
      expect(screen.getByLabelText("Who to share with")).toHaveValue("");
    });
  });

  it("takes no value for a link, because the gateway mints it", async () => {
    const { layer, doc } = await layerWithDoc();
    renderDialog(layer, doc);
    await screen.findByText("Not shared with anyone yet.");

    await userEvent.setup().selectOptions(screen.getByLabelText("Share with"), "link");
    expect(screen.queryByLabelText("Who to share with")).not.toBeInTheDocument();
  });

  it("shows a minted share token ONCE, with why it cannot be shown again", async () => {
    const { layer, doc } = await layerWithDoc();
    renderDialog(layer, doc);
    await screen.findByText("Not shared with anyone yet.");

    await shareWith("link");

    const token = await screen.findByText(/^tok-/);
    expect(token).toBeInTheDocument();
    expect(screen.getByText(/only a hash is stored/)).toBeInTheDocument();
  });

  it("grants at the chosen access level", async () => {
    const { layer, doc } = await layerWithDoc();
    const grant = vi.spyOn(layer, "grantWorkspaceAccess");
    renderDialog(layer, doc);
    await screen.findByText("Not shared with anyone yet.");

    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText("Access level"), "edit");
    await user.type(screen.getByLabelText("Who to share with"), "@ana:agency.gov");
    await user.click(screen.getByRole("button", { name: "Share" }));

    await waitFor(() => {
      expect(grant).toHaveBeenCalledWith(
        doc.docId,
        { kind: "user", value: "@ana:agency.gov" },
        "edit",
      );
    });
  });
});

describe("revoking", () => {
  it("removes the row it was asked to remove", async () => {
    const { layer, doc } = await layerWithDoc();
    await layer.grantWorkspaceAccess(doc.docId, { kind: "user", value: "@ana:agency.gov" }, "view");
    renderDialog(layer, doc);
    await screen.findByText("@ana:agency.gov");

    await userEvent.setup().click(screen.getByRole("button", { name: "Remove" }));

    await waitFor(() => {
      expect(screen.queryByText("@ana:agency.gov")).not.toBeInTheDocument();
    });
    expect(screen.getByText("Not shared with anyone yet.")).toBeInTheDocument();
  });

  it("names the STORED principal, so a revoke removes the row it displayed", async () => {
    // The bug this guards: a revoke that re-derived a principal instead of naming
    // the stored one deleted nothing and reported success, leaving a live link.
    const { layer, doc } = await layerWithDoc();
    await layer.grantWorkspaceAccess(doc.docId, { kind: "link", value: "" }, "view");
    const rows = await layer.listWorkspaceAcl(doc.docId);
    const revoke = vi.spyOn(layer, "revokeWorkspaceAccess");
    renderDialog(layer, doc);
    await screen.findByText("Anyone with the link");

    await userEvent.setup().click(screen.getByRole("button", { name: "Remove" }));

    await waitFor(() => {
      expect(revoke).toHaveBeenCalledWith(doc.docId, rows[0]?.principal);
    });
  });

  it("surfaces a failed revoke instead of pretending it worked", async () => {
    const { layer, doc } = await layerWithDoc();
    await layer.grantWorkspaceAccess(doc.docId, { kind: "user", value: "@ana:agency.gov" }, "view");
    vi.spyOn(layer, "revokeWorkspaceAccess").mockRejectedValue(new Error("gateway unreachable"));
    renderDialog(layer, doc);
    await screen.findByText("@ana:agency.gov");

    await userEvent.setup().click(screen.getByRole("button", { name: "Remove" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("gateway unreachable");
    expect(screen.getByText("@ana:agency.gov")).toBeInTheDocument();
  });
});

describe("closing", () => {
  it("calls back when Close is pressed", async () => {
    const { layer, doc } = await layerWithDoc();
    const onClose = vi.fn();
    renderDialog(layer, doc, onClose);
    await screen.findByText("Not shared with anyone yet.");

    await userEvent.setup().click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("labels itself as a dialog for the document it is sharing", async () => {
    const { layer, doc } = await layerWithDoc();
    renderDialog(layer, doc);
    // Settle the mount's ACL load before asserting, so the state update it makes
    // lands inside the test rather than after it.
    await screen.findByText("Not shared with anyone yet.");
    expect(screen.getByRole("dialog", { name: "Share Q3 Plan" })).toBeInTheDocument();
  });
});
