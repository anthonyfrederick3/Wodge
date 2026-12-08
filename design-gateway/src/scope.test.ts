import { describe, expect, it } from "vitest";
import { extractScope, ScopeError } from "./scope.js";
import { lookup } from "./policy.js";

const ROOT = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const TRANSIT = "application/transit+json";

const entryFor = (method: string) => {
  const entry = lookup(method);
  if (entry === undefined) throw new Error(`no policy entry for ${method}`);
  return entry;
};

/** A transit map body, the shape Penpot's client actually sends. */
const transitBody = (pairs: Record<string, string>): string =>
  JSON.stringify(["^ ", ...Object.entries(pairs).flatMap(([k, v]) => [`~:${k}`, `~u${v}`])]);

describe("query extraction", () => {
  it("reads a file id from the query string", () => {
    const result = extractScope({
      entry: entryFor("get-file"),
      query: new URLSearchParams({ id: ROOT }),
      body: "",
      contentType: "",
    });
    expect(result.fileIds).toEqual([ROOT]);
  });
});

describe("body is authoritative", () => {
  /**
   * Penpot merges the decoded body OVER the query string, so the body's file id
   * is the one its handler uses. A gateway that read only the query could be shown
   * the ticket's file while Penpot acted on another.
   */
  it("reads the file id from a transit body", () => {
    const result = extractScope({
      entry: entryFor("update-file"),
      query: new URLSearchParams(),
      body: transitBody({ id: ROOT }),
      contentType: TRANSIT,
    });
    expect(result.fileIds).toEqual([ROOT]);
  });

  it("refuses a request whose query and body name different files", () => {
    expect(() =>
      extractScope({
        entry: entryFor("update-file"),
        query: new URLSearchParams({ id: ROOT }),
        body: transitBody({ id: OTHER }),
        contentType: TRANSIT,
      }),
    ).toThrow(ScopeError);
  });

  it("accepts a request whose query and body agree", () => {
    const result = extractScope({
      entry: entryFor("update-file"),
      query: new URLSearchParams({ id: ROOT }),
      body: transitBody({ id: ROOT }),
      contentType: TRANSIT,
    });
    expect(result.fileIds).toEqual([ROOT]);
  });

  it("refuses a body it cannot decode rather than falling back to the query", () => {
    expect(() =>
      extractScope({
        entry: entryFor("update-file"),
        query: new URLSearchParams({ id: ROOT }),
        body: "{not transit",
        contentType: TRANSIT,
      }),
    ).toThrow(ScopeError);
  });

  /**
   * Transit re-uses a cache back-reference once a key repeats. A hand-rolled
   * reader would be right on a small body and wrong on a large one, which is why
   * the reference decoder is used.
   */
  it("handles a body with repeated (cached) keys", () => {
    const body = JSON.stringify([
      "^ ",
      "~:id",
      `~u${ROOT}`,
      "~:changes",
      [
        ["^ ", "~:file-id", `~u${ROOT}`],
        ["^ ", "^1", `~u${ROOT}`],
      ],
    ]);
    const result = extractScope({
      entry: entryFor("update-file"),
      query: new URLSearchParams(),
      body,
      contentType: TRANSIT,
    });
    expect(result.fileIds).toEqual([ROOT]);
  });
});

describe("non-transit bodies", () => {
  /**
   * Penpot accepts JSON as well as transit and merges it over the query
   * identically, so a JSON body is exactly as authoritative — and exactly as
   * capable of showing the gateway one file while Penpot acts on another.
   */
  it("reads a file id from a JSON body", () => {
    const result = extractScope({
      entry: entryFor("update-file"),
      query: new URLSearchParams(),
      body: JSON.stringify({ id: ROOT }),
      contentType: "application/json",
    });
    expect(result.fileIds).toEqual([ROOT]);
  });

  it("refuses a JSON body that disagrees with the query", () => {
    expect(() =>
      extractScope({
        entry: entryFor("update-file"),
        query: new URLSearchParams({ id: ROOT }),
        body: JSON.stringify({ id: OTHER }),
        contentType: "application/json",
      }),
    ).toThrow(ScopeError);
  });

  /** Penpot's key normalisation accepts camelCase, so the gateway must see it too. */
  it("reads a camelCase JSON field", () => {
    const result = extractScope({
      entry: entryFor("upload-file-media-object"),
      query: new URLSearchParams(),
      body: JSON.stringify({ fileId: OTHER }),
      contentType: "application/json",
    });
    expect(result.fileIds).toEqual([OTHER]);
  });

  it("reads a file id out of a multipart body", () => {
    const boundary = "----x";
    const body =
      `--${boundary}\r\nContent-Disposition: form-data; name="file-id"\r\n\r\n${ROOT}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="content"\r\n\r\nbytes\r\n--${boundary}--`;
    const result = extractScope({
      entry: entryFor("upload-file-media-object"),
      query: new URLSearchParams(),
      body,
      contentType: `multipart/form-data; boundary=${boundary}`,
    });
    expect(result.fileIds).toEqual([ROOT]);
  });

  it("refuses a multipart body that disagrees with the query", () => {
    const boundary = "----x";
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="file-id"\r\n\r\n${OTHER}\r\n--${boundary}--`;
    expect(() =>
      extractScope({
        entry: entryFor("upload-file-media-object"),
        query: new URLSearchParams({ "file-id": ROOT }),
        body,
        contentType: `multipart/form-data; boundary=${boundary}`,
      }),
    ).toThrow(ScopeError);
  });

  /**
   * The whole defence: a content-type the gateway cannot read is a body whose
   * scope it cannot see, so it must be refused rather than waved through on the
   * strength of the query alone.
   */
  it("refuses a body in a content-type it cannot parse", () => {
    expect(() =>
      extractScope({
        entry: entryFor("update-file"),
        query: new URLSearchParams({ id: ROOT }),
        body: "id=" + OTHER,
        contentType: "application/x-www-form-urlencoded",
      }),
    ).toThrow(ScopeError);
  });
});

describe("composite object ids", () => {
  /**
   * `delete-file-object-thumbnails` carries no file-id field at all — its ids are
   * "<file-id>/<page-id>/<frame-id>/<tag>", so the scope has to be parsed out.
   */
  it("takes the file from each object id's first segment", () => {
    const body = JSON.stringify(["^ ", "~:object-ids", [`${ROOT}/p/f/tag`, `${ROOT}/p2/f2/tag`]]);
    const result = extractScope({
      entry: entryFor("delete-file-object-thumbnails"),
      query: new URLSearchParams(),
      body,
      contentType: TRANSIT,
    });
    expect(result.fileIds).toEqual([ROOT]);
  });

  it("surfaces every distinct file named, so a mixed batch cannot hide one", () => {
    const body = JSON.stringify(["^ ", "~:object-ids", [`${ROOT}/p/f/tag`, `${OTHER}/p/f/tag`]]);
    const result = extractScope({
      entry: entryFor("delete-file-object-thumbnails"),
      query: new URLSearchParams(),
      body,
      contentType: TRANSIT,
    });
    // Both are returned; authorise() is what refuses the out-of-scope one.
    expect(new Set(result.fileIds)).toEqual(new Set([ROOT, OTHER]));
  });

  it("refuses an object id that names no file", () => {
    const body = JSON.stringify(["^ ", "~:object-ids", ["/p/f/tag"]]);
    expect(() =>
      extractScope({
        entry: entryFor("delete-file-object-thumbnails"),
        query: new URLSearchParams(),
        body,
        contentType: TRANSIT,
      }),
    ).toThrow(ScopeError);
  });
});
