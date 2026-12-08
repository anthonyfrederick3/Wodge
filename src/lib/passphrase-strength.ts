import { ZxcvbnFactory, type OptionsType } from "@zxcvbn-ts/core";
import { adjacencyGraphs, dictionary as commonDictionary } from "@zxcvbn-ts/language-common";
import { dictionary as enDictionary, translations as enTranslations } from "@zxcvbn-ts/language-en";

/**
 * The strength policy IS the security control for passphrase-derived Secret
 * Storage: 4S has no server-side guess limit, so a weak passphrase is
 * offline-brute-forceable from the homeserver blob. A passphrase is acceptable
 * only when it reaches zxcvbn's strongest tier AND clears a hard length floor.
 * This pure module is the single source of truth shared by the UI meter and
 * every TS data-layer entry point.
 */
export const PASSPHRASE_MIN_SCORE = 4;
export const PASSPHRASE_MIN_LENGTH = 12;

export interface PassphraseStrength {
  /** zxcvbn strength estimate, 0 (weakest) to 4 (strongest). */
  score: 0 | 1 | 2 | 3 | 4;
  /** True only when both the score and length gates pass. */
  acceptable: boolean;
  /** A single high-level reason the passphrase is weak, when available. */
  warning?: string;
  /** Actionable tips for strengthening the passphrase. */
  suggestions: string[];
}

// Configure the estimator once, at module load: merge the common + English
// dictionaries and use the common keyboard adjacency graphs so spatial patterns
// (e.g. "qwerty") are detected. The instance is stateless and reusable.
const options: OptionsType = {
  dictionary: {
    ...commonDictionary,
    ...enDictionary,
  },
  graphs: adjacencyGraphs,
  translations: enTranslations,
};

const zxcvbn = new ZxcvbnFactory(options);

/**
 * Estimate the strength of a candidate recovery passphrase.
 *
 * @param passphrase The candidate passphrase.
 * @param userInputs Context strings (e.g. the user id) that the passphrase must
 *   not resemble; matches are heavily penalized.
 */
export function passphraseStrength(passphrase: string, userInputs?: string[]): PassphraseStrength {
  const result = zxcvbn.check(passphrase, userInputs);
  const score = result.score;
  const acceptable = score >= PASSPHRASE_MIN_SCORE && passphrase.length >= PASSPHRASE_MIN_LENGTH;

  // `warning` is `string | null` from zxcvbn; under exactOptionalPropertyTypes
  // an optional property must be omitted rather than set to undefined.
  return {
    score,
    acceptable,
    suggestions: result.feedback.suggestions,
    ...(result.feedback.warning ? { warning: result.feedback.warning } : {}),
  };
}
