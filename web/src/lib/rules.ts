// What makes a usable username and a good passphrase.

export const normalizeUsername = (raw: string): string => raw.trim().toLowerCase();

/** Problems with a username, or null if it is fine. Mirrors the server's rule. */
export function usernameProblem(raw: string): string | null {
  const name = normalizeUsername(raw);
  if (name.length < 3) return 'Use at least 3 characters.';
  if (name.length > 32) return 'Use at most 32 characters.';
  if (!/^[a-z0-9._-]+$/.test(name)) return 'Use letters, digits, dots, dashes or underscores.';
  return null;
}

/** A rough strength estimate: bits of entropy if the characters were random. */
export function passphraseStrength(p: string): { score: 0 | 1 | 2 | 3 | 4; hint: string } {
  if (!p) return { score: 0, hint: '' };
  let pool = 0;
  if (/[a-z]/.test(p)) pool += 26;
  if (/[A-Z]/.test(p)) pool += 26;
  if (/[0-9]/.test(p)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(p)) pool += 32;
  const characters = [...p];
  const unique = new Set(characters).size;
  const bits = Math.log2(Math.max(pool, 2)) * Math.min(characters.length, unique * 2.5);
  const words = p.trim().split(/\s+/).length;
  if (characters.length < 12) return { score: 1, hint: 'Use at least 12 characters.' };
  if (bits < 50) return { score: 2, hint: 'Weak. Add a few more words.' };
  if (bits < 70) return { score: 3, hint: words >= 3 ? 'Good.' : 'Good. A sentence you can remember is even better.' };
  return { score: 4, hint: 'Strong.' };
}

/** The rule wherever a new passphrase is created: 12 characters and the top score. */
export function passphraseProblem(value: string): string | null {
  if ([...value].length < 12) return 'Use at least 12 characters.';
  if (passphraseStrength(value).score < 4) return 'Use a strong passphrase. Add a few more unrelated words.';
  return null;
}
