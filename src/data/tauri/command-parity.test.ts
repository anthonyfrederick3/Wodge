import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

/**
 * Command-name marshalling guard (audit-cleanup: Tauri contract conformance).
 *
 * The Tauri adapter is two halves joined by an IPC string: the TS shim
 * (`TauriDataLayer.ts`) calls `invoke("<command>", args)`, and Rust registers the
 * matching `#[tauri::command]` in `lib.rs`'s `generate_handler!`. Nothing else
 * proves those two halves agree:
 *   - `TauriDataLayer.test.ts` MOCKS `invoke`, so it asserts the shim SENDS a
 *     name — never that Rust ANSWERS it.
 *   - `dto-parity.test.ts` guards the DTO field shapes crossing the bridge, not
 *     the command names.
 *   - Rust compiles a renamed/removed command with no complaint, and TS compiles
 *     a typo'd string with no complaint.
 * So a rename on either side (or a newly-wired shim method whose Rust command was
 * never registered) passes every existing test yet fails at runtime as an
 * unhandled `invoke` rejection — "command <x> not found". This test closes that
 * seam: the shim's invoked set and the Rust registry must correspond.
 *
 * Like `dto-parity.test.ts`, it parses source (TS AST + a Rust regex) and fails
 * LOUDLY if either parse yields nothing, so a parser that silently matches zero
 * commands can't pass by asserting `[] ⊆ []`. The Rust side is comment-stripped
 * first so a commented-out registration can't masquerade as live.
 *
 * Scope: both inputs are hand-authored, controlled repo files (the shim + the
 * command registry), so the parsers assume well-formed, non-adversarial source.
 * They intentionally do NOT defend against pathological input that never occurs
 * here — nested Rust block comments, a `commands::`/`generate_handler!` token
 * buried in a string literal, or an invoke call reached through a re-aliased
 * binding (`const call = invoke`). Every realistic drift — a rename on either
 * side, a typo, a commented-out or unregistered command, a dead command, a
 * removed caller — is caught (see the mutation checks in the accompanying work).
 * Closing the theoretical edges would need a full Rust lexer + a TS type-checker
 * program, which is not worth its weight for two files we control.
 */

// vitest runs from the repo root, so resolve files from cwd.
function repoFile(rel: string): string {
  return readFileSync(join(process.cwd(), rel), "utf8");
}

/**
 * The shim imports `invoke` from `./tauri-invoke` as a plain (un-aliased) named
 * import, and {@link shimInvokedCommands} keys off that exact identifier. Pin the
 * assumption: if the import is aliased, renamed, or dropped, the identifier walk
 * would silently collect the wrong calls — so fail here instead, pointing at the
 * parser that needs updating.
 */
function assertBareInvokeImport(sf: ts.SourceFile): void {
  // Imports are top-level statements — no recursion needed.
  const hasBareInvoke = sf.statements.some((stmt) => {
    if (
      !ts.isImportDeclaration(stmt) ||
      !ts.isStringLiteral(stmt.moduleSpecifier) ||
      stmt.moduleSpecifier.text !== "./tauri-invoke"
    ) {
      return false;
    }
    const named = stmt.importClause?.namedBindings;
    // A plain `import { invoke }`: `propertyName` is undefined and the local name
    // is `invoke`. An alias (`import { x as invoke }`) sets propertyName and would
    // break the identifier-based walk — so it does not count.
    return (
      named !== undefined &&
      ts.isNamedImports(named) &&
      named.elements.some((e) => e.propertyName === undefined && e.name.text === "invoke")
    );
  });
  if (!hasBareInvoke) {
    throw new Error(
      "TauriDataLayer.ts must import `invoke` as a bare named import from './tauri-invoke' — " +
        "the command-parity parser keys off that identifier",
    );
  }
}

/**
 * Every command name the shim passes to `invoke(...)`. Walks the AST for calls to
 * the bare `invoke` identifier (the binding pinned by {@link assertBareInvokeImport})
 * and reads the string-literal first argument. A non-literal first argument (a
 * variable / template) can't be statically verified against the registry, so it
 * throws rather than skip — the guard must never under-collect silently.
 */
function shimInvokedCommands(source: string): Set<string> {
  const sf = ts.createSourceFile("TauriDataLayer.ts", source, ts.ScriptTarget.Latest, true);
  assertBareInvokeImport(sf);
  const commands = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "invoke"
    ) {
      const first = node.arguments[0];
      if (first === undefined || !ts.isStringLiteralLike(first)) {
        throw new Error(
          "invoke() called with a non-literal command name — this guard can't verify it statically",
        );
      }
      commands.add(first.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (commands.size === 0) throw new Error("No invoke() commands parsed from TauriDataLayer.ts");
  return commands;
}

/**
 * Strip Rust line + block comments so a commented-out `commands::foo` (or a
 * `generate_handler![` inside a comment) can't be mistaken for a live
 * registration. lib.rs registers commands with no string literals on those
 * lines, so a naive strip is safe for this controlled source.
 */
function stripRustComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

/**
 * Every command registered in `lib.rs`'s `tauri::generate_handler![ ... ]` block,
 * as its bare command name (`commands::foo` → `foo`). Parsed from comment-stripped
 * source, and the registry holds only `commands::<name>` paths (no nested
 * brackets), so the non-greedy `]` terminator lands on the block's real close.
 */
function registeredCommands(source: string): Set<string> {
  const block = /generate_handler!\s*\[([\s\S]*?)\]/.exec(stripRustComments(source));
  const body = block?.[1];
  if (body === undefined) throw new Error("generate_handler![...] block not found in lib.rs");
  const commands = new Set<string>();
  for (const m of body.matchAll(/commands::([a-z_][a-z0-9_]*)/g)) {
    const name = m[1];
    if (name !== undefined) commands.add(name);
  }
  if (commands.size === 0) throw new Error("No commands parsed from lib.rs generate_handler!");
  return commands;
}

/**
 * Registered commands the data-layer shim deliberately does NOT invoke, mapped to
 * the file that DOES invoke them. Keep this minimal — every entry is a command the
 * contract suite can never reach, exempt from the "registered ⇒ invoked by the
 * shim" direction below. The `caller` keeps the exemption honest: if that call is
 * removed, the command is genuinely dead and the allowlist test fails.
 */
const INVOKED_OUTSIDE_SHIM: ReadonlyMap<string, { why: string; caller: string }> = new Map([
  [
    "show_main_window",
    {
      why: "anti-flash window reveal — a shell concern, not a MatrixDataLayer method",
      caller: "src/main.tsx",
    },
  ],
]);

const shim = shimInvokedCommands(repoFile("src/data/tauri/TauriDataLayer.ts"));
const registered = registeredCommands(repoFile("src-tauri/src/lib.rs"));

describe("Tauri shim ⟷ Rust command registry parity", () => {
  it("every command the shim invokes is a registered #[tauri::command]", () => {
    // The failing direction at runtime: an unregistered name rejects as
    // "command <x> not found" the moment the user hits that path.
    const unregistered = [...shim].filter((c) => !registered.has(c)).sort();
    expect(
      unregistered,
      `TauriDataLayer.ts invokes command(s) not registered in lib.rs: ${unregistered.join(", ")}`,
    ).toEqual([]);
  });

  it("every registered command is invoked by the shim (except documented shell commands)", () => {
    // The other direction: a Rust command renamed/added but left unwired in the
    // shim is dead — the contract behavior it backs is unreachable from the app.
    const uninvoked = [...registered]
      .filter((c) => !shim.has(c) && !INVOKED_OUTSIDE_SHIM.has(c))
      .sort();
    expect(
      uninvoked,
      `lib.rs registers command(s) the shim never invokes: ${uninvoked.join(", ")}`,
    ).toEqual([]);
  });

  it("the allowlist stays honest — each exempt command is registered and still invoked by its caller", () => {
    // Guards the allowlist from rotting three ways: an entry must (a) still be a
    // real registration, (b) NOT be one the shim now invokes (drop it then), and
    // (c) still be invoked by the external caller it documents — else the command
    // is dead and the exemption is masking that.
    for (const [command, { why, caller }] of INVOKED_OUTSIDE_SHIM) {
      expect(
        registered.has(command),
        `allowlisted command "${command}" is no longer registered`,
      ).toBe(true);
      expect(
        shim.has(command),
        `allowlisted command "${command}" (${why}) is now invoked by the shim — drop it from the allowlist`,
      ).toBe(false);
      // Match the quoted string literal (how it reaches `invoke`), not a bare
      // substring — else a rename to a superstring (`"x_renamed"`) would still
      // "contain" the old name and mask the rot.
      expect(
        repoFile(caller).includes(`"${command}"`),
        `allowlisted command "${command}" is no longer invoked from ${caller} — it is dead, or the allowlist is stale`,
      ).toBe(true);
    }
  });
});
