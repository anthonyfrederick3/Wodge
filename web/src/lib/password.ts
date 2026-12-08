// The password generator.

import { random } from './bytes';

const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGITS = '23456789';
const SYMBOLS = '!@#$%^&*-_=+?';

/** Uniform random index below `n`, without modulo bias. */
function below(n: number): number {
  const limit = 256 - (256 % n);
  for (;;) {
    const [byte] = random(1);
    if (byte < limit) return byte % n;
  }
}

export interface GeneratorOptions {
  length: number;
  symbols: boolean;
}

/** A random password that always contains every selected character class. */
export function generatePassword(opts: GeneratorOptions = { length: 20, symbols: true }): string {
  const classes = [LOWER, UPPER, DIGITS, ...(opts.symbols ? [SYMBOLS] : [])];
  const all = classes.join('');
  const length = Math.max(opts.length, classes.length);
  const out: string[] = classes.map((c) => c[below(c.length)]);
  while (out.length < length) out.push(all[below(all.length)]);
  for (let i = out.length - 1; i > 0; i--) {
    const j = below(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join('');
}
