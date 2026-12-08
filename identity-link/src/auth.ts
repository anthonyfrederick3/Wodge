import { timingSafeEqual } from "node:crypto";

/**
 * Only `workspace-gateway` may ask this service anything (spec invariant 7.12).
 *
 * Compared in constant time: a byte-by-byte early return leaks the secret to a
 * caller willing to time enough requests, and this secret guards the one process
 * in the tier holding a Synapse admin credential.
 */
export function createCallerAuth(key: Buffer): (header: string | undefined) => boolean {
  return (header: string | undefined): boolean => {
    if (header === undefined) return false;
    const [scheme, value] = header.split(" ");
    if (scheme !== "Bearer" || value === undefined || value === "") return false;
    const presented = Buffer.from(value, "base64url");
    // Unequal lengths cannot be compared in constant time; refuse rather than
    // throw. The length is not a secret — the bytes are.
    if (presented.length !== key.length) return false;
    return timingSafeEqual(presented, key);
  };
}
