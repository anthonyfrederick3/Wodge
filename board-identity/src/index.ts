/**
 * How a board id carries the scope that governs it.
 *
 * A board id is `<scopeId>|<unique>`, and the scope half is what decides which
 * room's access control applies. That makes this grammar a security boundary
 * rather than a formatting convention: a parse that returns the wrong scope
 * grades a board against the wrong room.
 *
 * Its own package, with no dependencies, because both a browser bundle and an
 * out-of-workspace Node service consume it. A pure module would not be enough —
 * the service compiles with `rootDir: "src"` under NodeNext and cannot import
 * TypeScript from outside that root — so this builds to JavaScript with
 * declarations, and both sides depend on the artifact.
 */

const SEPARATOR = "|";

/**
 * The id for a board in a scope.
 *
 * THROWS rather than producing an id that cannot be parsed back. Both halves
 * must be non-empty and free of the separator: with a separator in either,
 * `boardIdFor("!r:s", "a|b")` reads back as scope `!r:s|a`, so the board would
 * be authorised against a room it does not belong to — or, if no such room
 * exists, be permanently unopenable. Refused where it is created, because
 * nothing downstream can tell a mangled id from a legitimate one.
 */
export const boardIdFor = (scopeId: string, unique: string): string => {
  if (scopeId === "") throw new Error("A board id needs a scope");
  if (unique === "") throw new Error("A board id needs a unique part");
  if (scopeId.includes(SEPARATOR) || unique.includes(SEPARATOR)) {
    throw new Error(`A board id may not contain ${SEPARATOR}: ${scopeId}${SEPARATOR}${unique}`);
  }
  return `${scopeId}${SEPARATOR}${unique}`;
};

/**
 * The scope a board id names, or `null` if it is not one of ours.
 *
 * Accepts exactly what {@link boardIdFor} produces and nothing else. The two
 * have to agree in both directions: a parser stricter than the builder rejects
 * live boards, and one looser than it accepts ids the builder would never make —
 * which is where a wrong-but-plausible scope comes from.
 *
 * Ids arrive from outside, in pasted references and links, so this is a
 * validating parse rather than a split.
 */
export const scopeOf = (boardId: string): string | null => {
  const at = boardId.indexOf(SEPARATOR);
  // No separator, or nothing on one side of it.
  if (at <= 0 || at === boardId.length - 1) return null;
  const scope = boardId.slice(0, at);
  const unique = boardId.slice(at + 1);
  // A second separator means this is not an id this module built, and guessing
  // which one is the boundary is guessing which room governs the board.
  if (unique.includes(SEPARATOR)) return null;
  return scope;
};
