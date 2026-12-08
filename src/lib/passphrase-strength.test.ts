import { describe, it, expect } from "vitest";
import {
  passphraseStrength,
  PASSPHRASE_MIN_SCORE,
  PASSPHRASE_MIN_LENGTH,
} from "./passphrase-strength";

describe("passphraseStrength", () => {
  it("exposes the policy thresholds", () => {
    expect(PASSPHRASE_MIN_SCORE).toBe(4);
    expect(PASSPHRASE_MIN_LENGTH).toBe(12);
  });

  it("rejects a short, commonly used passphrase", () => {
    const result = passphraseStrength("password123");
    expect(result.acceptable).toBe(false);
    expect(result.score).toBeLessThanOrEqual(2);
  });

  it("accepts a long, high-entropy passphrase", () => {
    const result = passphraseStrength("correct horse battery staple vault 7");
    expect(result.acceptable).toBe(true);
    expect(result.score).toBe(4);
  });

  it("enforces the length floor even when the score is maxed out", () => {
    const strong11 = "aB3$xY9!qLz"; // 11 chars, four character classes
    expect(strong11.length).toBeLessThan(PASSPHRASE_MIN_LENGTH);
    const result = passphraseStrength(strong11);
    expect(result.score).toBe(4);
    expect(result.acceptable).toBe(false);
  });

  it("penalizes a passphrase that matches a userInputs entry", () => {
    const phrase = "Riverstone Meadow Lantern 42";
    const clean = passphraseStrength(phrase);
    expect(clean.acceptable).toBe(true);

    const penalized = passphraseStrength(phrase, [phrase]);
    expect(penalized.score).toBeLessThan(clean.score);
    expect(penalized.acceptable).toBe(false);
  });
});
