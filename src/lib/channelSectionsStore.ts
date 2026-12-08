import { emptyStore, type ChannelSectionsStore, type ChannelCategory } from "./channelSections";

const KNOWN_VERSION = 1;
const KNOWN_KEYS = new Set(["version", "categories", "assignments"]);

export interface DecodedStore {
  store: ChannelSectionsStore;
  unknown: Record<string, unknown>;
  readOnly: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function coerceCategories(v: unknown): ChannelCategory[] {
  if (!Array.isArray(v)) return [];
  const out: ChannelCategory[] = [];
  for (const c of v) {
    if (
      isRecord(c) &&
      typeof c.id === "string" &&
      typeof c.name === "string" &&
      typeof c.order === "number"
    ) {
      // spread FIRST to preserve unknown per-category fields (forward-compat), then pin the known keys
      out.push({ ...c, id: c.id, name: c.name, order: c.order });
    }
  }
  return out;
}

function coerceAssignments(v: unknown): Record<string, string> {
  if (!isRecord(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) if (typeof val === "string") out[k] = val;
  return out;
}

export function decodeStore(raw: unknown): DecodedStore {
  if (!isRecord(raw)) return { store: emptyStore(), unknown: {}, readOnly: false };
  const version = typeof raw.version === "number" ? raw.version : KNOWN_VERSION;
  const readOnly = version > KNOWN_VERSION;
  const unknown: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) if (!KNOWN_KEYS.has(k)) unknown[k] = v;
  const store: ChannelSectionsStore = {
    version: 1,
    categories: coerceCategories(raw.categories),
    assignments: coerceAssignments(raw.assignments),
  };
  return { store, unknown, readOnly };
}

/** Read-modify-write: decode `raw`, apply `fn`, re-attach unknown keys. No-op content if readOnly. */
export function applyMutation(
  raw: unknown,
  fn: (s: ChannelSectionsStore) => ChannelSectionsStore,
): { content: Record<string, unknown>; readOnly: boolean } {
  const { store, unknown, readOnly } = decodeStore(raw);
  if (readOnly) return { content: isRecord(raw) ? raw : {}, readOnly: true };
  const next = fn(store);
  return { content: { ...unknown, ...next }, readOnly: false };
}
