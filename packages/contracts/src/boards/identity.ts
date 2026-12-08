/**
 * Board identity, re-exported so browser callers import from `@chat/contracts`.
 *
 * The implementation lives in the standalone `board-identity` package because
 * `jam-sync` consumes it too, and a service compiling with `rootDir: "src"`
 * cannot import TypeScript from outside that root. One definition, two
 * consumers, no second copy of a grammar that decides which room governs a
 * board.
 */
export { boardIdFor, scopeOf } from "board-identity";
