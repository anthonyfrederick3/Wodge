import type { Message, SearchHit, SearchQuery } from '../client/rooms';

const fold = (s: string): string => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const words = (s: string): string[] => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let before: number[] = [];
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1;
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + same);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) next[j] = Math.min(next[j], before[j - 2] + 1);
      best = Math.min(best, next[j]);
    }
    if (best > max) return false;
    before = row;
    row = next;
  }
  return row[b.length] <= max;
}

function match(term: string, haystack: string[]): number {
  let score = 0;
  const slack = term.length >= 8 ? 2 : term.length >= 4 ? 1 : 0;
  for (const word of haystack) {
    if (word === term) return 4;
    if (word.startsWith(term)) score = Math.max(score, 3);
    else if (term.length > 2 && word.includes(term)) score = Math.max(score, 2);
    else if (slack && score < 1 && (within(term, word, slack) || within(term, word.slice(0, term.length), slack))) score = 1;
  }
  return score;
}

export function rank(query: SearchQuery, room: string, messages: readonly Message[], nameOf: (uid: string) => string): SearchHit[] {
  const terms = words(query.text);
  const hits: SearchHit[] = [];
  for (const message of messages) {
    if ((message.kind !== 'text' && message.kind !== 'file') || message.state) continue;
    if (query.from && message.from !== query.from) continue;
    if (query.files && message.kind !== 'file') continue;
    if (query.after && message.ts < query.after) continue;
    if (query.before && message.ts >= query.before) continue;
    const haystack = words(`${message.body} ${message.file?.name ?? ''} ${nameOf(message.from)}`);
    let score = 0;
    let missed = false;
    for (const term of terms) {
      const s = match(term, haystack);
      if (!s) missed = true;
      score += s;
    }
    if (missed || (!terms.length && !query.from && !query.files && !query.after && !query.before)) continue;
    hits.push({ room, message, score });
  }
  return hits;
}
