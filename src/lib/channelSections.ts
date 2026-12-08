export const CHANNEL_SECTIONS_TYPE = "us.teambespin.chat.channel_sections";

export interface ChannelCategory {
  id: string;
  name: string;
  order: number;
}
export interface ChannelSectionsStore {
  version: 1;
  categories: ChannelCategory[];
  assignments: Record<string, string>;
}

export type SortMode = "recent" | "alpha";

/** Minimal room shape the pure helpers rely on. */
export interface ChannelLike {
  id: string;
  name: string;
  lastActivityTs: number;
}

export function emptyStore(): ChannelSectionsStore {
  return { version: 1, categories: [], assignments: {} };
}

export function createCategory(
  s: ChannelSectionsStore,
  id: string,
  name: string,
): ChannelSectionsStore {
  if (s.categories.some((c) => c.id === id)) return s;
  return { ...s, categories: [...s.categories, { id, name, order: s.categories.length }] };
}

export function renameCategory(
  s: ChannelSectionsStore,
  id: string,
  name: string,
): ChannelSectionsStore {
  return { ...s, categories: s.categories.map((c) => (c.id === id ? { ...c, name } : c)) };
}

export function deleteCategory(s: ChannelSectionsStore, id: string): ChannelSectionsStore {
  const assignments: Record<string, string> = {};
  for (const [roomId, catId] of Object.entries(s.assignments)) {
    if (catId !== id) assignments[roomId] = catId;
  }
  return renumber({ ...s, categories: s.categories.filter((c) => c.id !== id), assignments });
}

export function reorderCategories(
  s: ChannelSectionsStore,
  orderedIds: string[],
): ChannelSectionsStore {
  const byId = new Map(s.categories.map((c) => [c.id, c]));
  const next = orderedIds.map((id) => byId.get(id)).filter((c): c is ChannelCategory => Boolean(c));
  for (const c of s.categories) if (!orderedIds.includes(c.id)) next.push(c);
  return renumber({ ...s, categories: next });
}

export function assign(
  s: ChannelSectionsStore,
  roomId: string,
  categoryId: string,
): ChannelSectionsStore {
  if (!s.categories.some((c) => c.id === categoryId)) return s;
  return { ...s, assignments: { ...s.assignments, [roomId]: categoryId } };
}

export function unassign(s: ChannelSectionsStore, roomId: string): ChannelSectionsStore {
  if (!(roomId in s.assignments)) return s;
  const assignments = Object.fromEntries(
    Object.entries(s.assignments).filter(([id]) => id !== roomId),
  );
  return { ...s, assignments };
}

export function sortChannels<T extends ChannelLike>(rooms: T[], mode: SortMode): T[] {
  const copy = [...rooms];
  copy.sort((a, b) =>
    mode === "alpha" ? a.name.localeCompare(b.name) : b.lastActivityTs - a.lastActivityTs,
  );
  return copy;
}

export interface GroupedChannels<T> {
  categories: { category: ChannelCategory; rooms: T[] }[];
  uncategorized: T[];
}

export function groupChannels<T extends ChannelLike>(
  s: ChannelSectionsStore,
  rooms: T[],
  mode: SortMode = "recent",
): GroupedChannels<T> {
  const ordered = [...s.categories].sort((a, b) => a.order - b.order);
  const byCat = new Map<string, T[]>(ordered.map((c) => [c.id, []]));
  const uncategorized: T[] = [];
  for (const room of rooms) {
    const catId = s.assignments[room.id];
    const bucket = catId ? byCat.get(catId) : undefined;
    if (bucket) bucket.push(room);
    else uncategorized.push(room);
  }
  return {
    categories: ordered.map((category) => ({
      category,
      rooms: sortChannels(byCat.get(category.id) ?? [], mode),
    })),
    uncategorized: sortChannels(uncategorized, mode),
  };
}

function renumber(s: ChannelSectionsStore): ChannelSectionsStore {
  return { ...s, categories: s.categories.map((c, i) => ({ ...c, order: i })) };
}
