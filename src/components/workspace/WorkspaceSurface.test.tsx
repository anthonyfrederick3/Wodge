import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WorkspaceDocContentDTO } from "@chat/contracts/dtos/rooms";
import { WorkspaceSurface } from "./WorkspaceSurface";
import { DataLayerContext } from "../../data/data-layer-context";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";

const noop = (): void => undefined;

const SESSION = { userId: "@owner:example.org", deviceId: "D", homeserver: "http://hs" };

const doc = (over: Partial<WorkspaceDocContentDTO> = {}): WorkspaceDocContentDTO => ({
  docId: "doc-1",
  title: "Q3 Plan",
  kind: "doc",
  capability: "edit",
  sessionKey: "sk-1",
  content: null,
  ...over,
});

const renderSurface = (
  d: WorkspaceDocContentDTO,
  layer = new InMemoryDataLayer({ session: SESSION as never }),
) =>
  render(
    <DataLayerContext.Provider value={layer}>
      <WorkspaceSurface doc={d} workspaceOrigin="https://cryptpad.test" onClose={noop} />
    </DataLayerContext.Provider>,
  );

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("WorkspaceSurface", () => {
  it("frames the app-served host with the CryptPad origin pinned in its URL", () => {
    renderSurface(doc());
    const frame = screen.getByTitle("Q3 Plan");
    expect(frame.getAttribute("src")).toContain("/workspace-host.html");
    expect(frame.getAttribute("src")).toContain(encodeURIComponent("https://cryptpad.test"));
  });

  it("shows the document title", () => {
    renderSurface(doc());
    expect(screen.getByText("Q3 Plan")).toBeInTheDocument();
  });

  it("marks a view-only session and offers no rename", () => {
    renderSurface(doc({ capability: "view" }));
    expect(screen.getByText("View only")).toBeInTheDocument();
    expect(screen.queryByTitle("Rename document")).not.toBeInTheDocument();
  });

  it("offers rename to an editor", () => {
    renderSurface(doc());
    expect(screen.getByTitle("Rename document")).toBeInTheDocument();
    expect(screen.queryByText("View only")).not.toBeInTheDocument();
  });

  it("renames through the data layer", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION as never });
    const created = await layer.createWorkspaceDoc("doc", "Q3 Plan", "sk-1");
    const rename = vi.spyOn(layer, "renameWorkspaceDoc");
    renderSurface(doc({ docId: created.docId }), layer);
    await userEvent.click(screen.getByTitle("Rename document"));
    const input = screen.getByLabelText("Document title");
    await userEvent.clear(input);
    await userEvent.type(input, "Renamed{Enter}");
    await waitFor(() => {
      expect(rename).toHaveBeenCalledWith(created.docId, "Renamed");
    });
  });
});
