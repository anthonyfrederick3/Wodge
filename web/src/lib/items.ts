// Searching, sorting and counting vault items.

import type { Item, ItemCounts, ItemData, ItemFilter } from '../client/contract';

/** What search looks at: never the secrets themselves. */
export function haystack(d: ItemData): string {
  return [d.title, d.username, d.url, ...(d.tags ?? []), ...(d.fields ?? []).map((f) => f.k)]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
}

/** Items in the order the list shows them: favourites first, then by title. */
export function listItems(items: Iterable<Item>, opts: ItemFilter): Item[] {
  const words = (opts.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const out: Item[] = [];
  for (const item of items) {
    if (item.deleted !== !!opts.trash) continue;
    if (opts.type && opts.type !== 'all' && item.data.type !== opts.type) continue;
    if (words.length && !words.every((w) => item.haystack.includes(w))) continue;
    out.push(item);
  }
  return out.sort(
    (a, b) =>
      Number(!!b.data.favorite) - Number(!!a.data.favorite) ||
      a.data.title.localeCompare(b.data.title, undefined, { sensitivity: 'base' }),
  );
}

export function countItems(items: Iterable<Item>): ItemCounts {
  const c: ItemCounts = { all: 0, login: 0, note: 0, secret: 0, trash: 0 };
  for (const item of items) {
    if (item.deleted) c.trash++;
    else {
      c.all++;
      c[item.data.type]++;
    }
  }
  return c;
}
