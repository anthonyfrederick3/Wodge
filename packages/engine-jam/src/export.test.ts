import type { JamElement } from "./document.ts";

/**
 * The exporter's decisions, with Excalidraw's renderer mocked: jsdom cannot
 * rasterise a canvas, and the real pixels are Playwright's to verify (Task 18).
 * What is OURS to test is what the renderer is handed and what comes back.
 */

const exportToBlob = vi.fn();
vi.mock("@excalidraw/excalidraw", () => ({
  exportToBlob: (options: unknown) => exportToBlob(options) as Promise<Blob>,
}));

const el = (id: string, over: Partial<JamElement> = {}): JamElement => ({
  id,
  type: "rectangle",
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  ...over,
});

beforeEach(() => {
  exportToBlob.mockReset();
  exportToBlob.mockResolvedValue(new Blob(["png-bytes"], { type: "image/png" }));
});

describe("renderSceneThumbnail", () => {
  it("produces a png blob from a scene", async () => {
    const { renderSceneThumbnail } = await import("./export.ts");
    const blob = await renderSceneThumbnail([el("a")]);
    expect(blob.type).toBe("image/png");
    expect(exportToBlob).toHaveBeenCalledWith(expect.objectContaining({ mimeType: "image/png" }));
  });

  it("produces a blob for an empty scene rather than throwing", async () => {
    const { renderSceneThumbnail } = await import("./export.ts");
    expect(await renderSceneThumbnail([])).toBeInstanceOf(Blob);
  });

  it("hands the scene's binary files through when a caller has them", async () => {
    // Image elements reference their payloads by fileId; exported with null the
    // thumbnail silently omits every image. The document port cannot supply
    // files yet (a recorded gap) — this pins that the exporter is not what
    // blocks it.
    const { renderSceneThumbnail } = await import("./export.ts");
    const files = { f1: { dataURL: "data:image/png;base64,xx" } };
    await renderSceneThumbnail([el("img", { type: "image" })], files);
    expect(exportToBlob.mock.calls[0]?.[0]).toMatchObject({ files });
  });

  it("drops tombstones before the renderer sizes the frame", async () => {
    // Excalidraw skips deleted elements when DRAWING, but the bounding box it
    // sizes the export by can still include them — a thumbnail mostly empty
    // because a large deleted shape stretched its frame misrepresents the board.
    const { renderSceneThumbnail } = await import("./export.ts");
    await renderSceneThumbnail([
      el("live"),
      el("gone", { isDeleted: true, x: 5000, y: 5000, width: 4000, height: 4000 }),
    ]);
    const handed = exportToBlob.mock.calls[0]?.[0] as { elements: { id: string }[] };
    expect(handed.elements.map((element) => element.id)).toEqual(["live"]);
  });
});
