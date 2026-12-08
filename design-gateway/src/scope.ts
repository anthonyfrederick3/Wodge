import transit from "transit-js";
import type { PolicyEntry } from "./policy.js";

/**
 * Working out which file(s) a request actually touches.
 *
 * The subtlety that decides whether this is safe: Penpot merges the decoded
 * request body **over** the query string (`update :params merge <body>`), so when
 * a file id appears in both, the BODY is the one the handler uses. A gateway that
 * scoped on the query alone would be bypassed by putting the ticket's file in the
 * query and a different file in the body — the query would satisfy the gateway
 * and the body would satisfy Penpot. So the body is authoritative here too, and a
 * disagreement between the two is treated as an attack rather than reconciled.
 *
 * Transit is decoded with the reference implementation rather than pattern-matched
 * out of the JSON. Transit maps use cache back-references (`"^0"`) once a key
 * repeats, so a hand-rolled reader would be correct on simple bodies and wrong on
 * exactly the large ones that matter.
 */

export class ScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScopeError";
  }
}

const reader = transit.reader("json");

/** Read the named keys out of a transit-encoded body. Unknown/absent keys are skipped. */
const readTransitFields = (body: string, fields: readonly string[]): Map<string, string> => {
  const found = new Map<string, string>();
  if (body.length === 0) return found;

  let decoded: unknown;
  try {
    decoded = reader.read(body);
  } catch {
    // A body we cannot decode is a body we cannot authorise.
    throw new ScopeError("request body is not decodable transit");
  }
  const map = decoded as { get?: (k: unknown) => unknown } | null;
  if (map === null || typeof map?.get !== "function") {
    throw new ScopeError("request body is not a transit map");
  }

  for (const field of fields) {
    const value = map.get(transit.keyword(field));
    if (value === null || value === undefined) continue;
    // Transit decodes a uuid to a UUID object and a string to a string; both
    // stringify to the canonical form.
    found.set(field, String(value));
  }
  return found;
};

/**
 * The `<file-id>/<page-id>/<frame-id>/<tag>` composite ids that
 * `delete-file-object-thumbnails` takes instead of a file id. The file is the
 * first segment — this is the only place a scope is parsed out of a string, and
 * it is done explicitly rather than by trusting the caller to send a matching
 * file-id field, because that method has no such field.
 */
const fileIdsFromObjectIds = (value: unknown): string[] => {
  const ids: string[] = [];
  const list = Array.isArray(value) ? value : [];
  for (const raw of list) {
    const text = String(raw);
    const first = text.split("/")[0];
    if (first === undefined || first.length === 0) {
      throw new ScopeError("object id does not name a file");
    }
    ids.push(first);
  }
  return ids;
};

/**
 * Read the named keys out of a JSON body.
 *
 * Penpot accepts `application/json` as well as transit, and merges it over the
 * query string identically — so a JSON body is exactly as authoritative, and
 * exactly as capable of showing the gateway one file while Penpot acts on
 * another. Penpot's own key normalisation accepts both `file-id` and `fileId`,
 * so both spellings are read here; a request that supplies both and disagrees
 * with itself is refused by the caller.
 */
const readJsonFields = (body: string, fields: readonly string[]): Map<string, string> => {
  const found = new Map<string, string>();
  if (body.length === 0) return found;
  let decoded: unknown;
  try {
    decoded = JSON.parse(body);
  } catch {
    throw new ScopeError("request body is not decodable JSON");
  }
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    throw new ScopeError("request body is not a JSON object");
  }
  const record = decoded as Record<string, unknown>;
  const camel = (name: string): string =>
    name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
  for (const field of fields) {
    const value = record[field] ?? record[camel(field)];
    if (value === null || value === undefined) continue;
    found.set(field, String(value));
  }
  return found;
};

/**
 * Read the named keys out of a multipart body.
 *
 * Only simple text form fields are read — which is all a file id ever is. The
 * point is not to parse multipart in general but to refuse to authorise a
 * multipart request whose scope we cannot actually see.
 */
const readMultipartFields = (
  body: string,
  contentType: string,
  fields: readonly string[],
): Map<string, string> => {
  const found = new Map<string, string>();
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (boundary === undefined) throw new ScopeError("multipart body declares no boundary");

  for (const part of body.split(`--${boundary.trim()}`)) {
    const nameMatch = /name="([^"]+)"/.exec(part);
    const name = nameMatch?.[1];
    if (name === undefined || !fields.includes(name)) continue;
    // The value is whatever follows the part's blank header/body separator.
    const split = part.indexOf("\r\n\r\n");
    if (split === -1) continue;
    found.set(
      name,
      part
        .slice(split + 4)
        .replace(/\r\n$/, "")
        .trim(),
    );
  }
  return found;
};

export interface ExtractInput {
  readonly entry: PolicyEntry;
  readonly query: URLSearchParams;
  /** The raw request body, already buffered. Empty for GETs. */
  readonly body: string;
  readonly contentType: string;
}

export interface ExtractResult {
  /** Every file id this call names directly. */
  readonly fileIds: readonly string[];
  /**
   * Resource ids whose owning file only the server knows (media sources, upload
   * sessions). The pipeline must resolve each before authorising; an entry that
   * declares them and gets no resolver is a denial, never a pass.
   */
  readonly indirectResourceIds: readonly string[];
}

export const extractScope = (input: ExtractInput): ExtractResult => {
  const { entry, query, body, contentType } = input;
  const fileIds = new Set<string>();
  const indirect: string[] = [];

  const isTransit = contentType.startsWith("application/transit+json");
  const isJson = contentType.startsWith("application/json");
  const isMultipart = contentType.startsWith("multipart/form-data");
  // Any field that could carry a file id must be readable from wherever it
  // actually lives, so declare the union of the two here.
  const bodyFields = [
    ...(entry.scope.bodyFileParams ?? []),
    ...(entry.scope.indirectResourceParams ?? []),
  ];

  /**
   * A body we cannot read is a body we cannot authorise.
   *
   * This is the whole defence against the shape of bypass where the query names
   * the ticket's file and the body names another: Penpot merges the body OVER
   * the query for transit AND for JSON, and reads multipart fields the same way,
   * so a content-type this function does not understand must be refused rather
   * than waved through on the strength of the query alone.
   */
  let bodyValues = new Map<string, string>();
  if (bodyFields.length > 0 && body.length > 0) {
    if (isTransit) bodyValues = readTransitFields(body, bodyFields);
    else if (isJson) bodyValues = readJsonFields(body, bodyFields);
    else if (isMultipart) bodyValues = readMultipartFields(body, contentType, bodyFields);
    else
      throw new ScopeError(`cannot authorise a ${contentType || "bodyless"} body for this method`);
  }

  for (const param of entry.scope.queryFileParams ?? []) {
    const fromQuery = query.get(param);
    if (fromQuery === null) continue;
    const fromBody = bodyValues.get(param);
    // Penpot would use the body's value. If the two disagree, the request is
    // trying to show the gateway one file and Penpot another.
    if (fromBody !== undefined && fromBody !== fromQuery) {
      throw new ScopeError(`request names two different files for ${param}`);
    }
    fileIds.add(fromQuery);
  }

  // Only the DECLARED file params become file ids; indirect params are handled
  // below, so a resource id is never mistaken for a file id.
  for (const param of entry.scope.bodyFileParams ?? []) {
    const value = bodyValues.get(param);
    if (value !== undefined) fileIds.add(value);
  }

  for (const param of entry.scope.indirectResourceParams ?? []) {
    // The one composite-id case is resolved inline; anything else is a real
    // indirect id that needs a server-side ownership lookup.
    if (param === "object-ids") {
      let raw: unknown = query.getAll(param);
      if (isTransit && body.length > 0) {
        const decoded = reader.read(body) as { get?: (k: unknown) => unknown };
        if (typeof decoded?.get === "function") raw = decoded.get(transit.keyword(param));
      } else if (isJson && body.length > 0) {
        raw = (JSON.parse(body) as Record<string, unknown>)[param] ?? raw;
      }
      for (const id of fileIdsFromObjectIds(raw)) fileIds.add(id);
      continue;
    }
    const value = bodyValues.get(param) ?? query.get(param) ?? undefined;
    if (value !== undefined) indirect.push(String(value));
  }

  return { fileIds: [...fileIds], indirectResourceIds: indirect };
};

export interface TeamExtractInput {
  readonly params: {
    readonly queryParams?: readonly string[];
    readonly bodyParams?: readonly string[];
  };
  readonly query: URLSearchParams;
  readonly body: string;
  readonly contentType: string;
}

/**
 * The team id a team-scoped call names — for `get-team`, whose scope is a team
 * rather than a file.
 *
 * The same body-over-query discipline as `extractScope`: Penpot merges the body
 * over the query, so a request that shows the gateway one team in the query and
 * Penpot another in the body is refused, not reconciled. Returns the single team
 * id, or undefined when the call names none (which the caller treats as a denial).
 */
export const extractTeamId = (input: TeamExtractInput): string | undefined => {
  const { params, query, body, contentType } = input;
  const bodyFields = params.bodyParams ?? [];
  const isTransit = contentType.startsWith("application/transit+json");
  const isJson = contentType.startsWith("application/json");
  const isMultipart = contentType.startsWith("multipart/form-data");

  let bodyValues = new Map<string, string>();
  if (bodyFields.length > 0 && body.length > 0) {
    if (isTransit) bodyValues = readTransitFields(body, bodyFields);
    else if (isJson) bodyValues = readJsonFields(body, bodyFields);
    else if (isMultipart) bodyValues = readMultipartFields(body, contentType, bodyFields);
    else
      throw new ScopeError(`cannot authorise a ${contentType || "bodyless"} body for this method`);
  }

  const found = new Set<string>();
  for (const param of params.queryParams ?? []) {
    const fromQuery = query.get(param);
    if (fromQuery === null) continue;
    const fromBody = bodyValues.get(param);
    if (fromBody !== undefined && fromBody !== fromQuery) {
      throw new ScopeError(`request names two different teams for ${param}`);
    }
    found.add(fromQuery);
  }
  for (const param of params.bodyParams ?? []) {
    const value = bodyValues.get(param);
    if (value !== undefined) found.add(value);
  }
  if (found.size > 1) throw new ScopeError("request names more than one team");
  return [...found][0];
};
