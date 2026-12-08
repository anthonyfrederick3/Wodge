import { describe, it, expect, vi, afterEach } from "vitest";
import * as fc from "fast-check";
import { DEFAULT_SAFE_FIELDS } from "./log-safe-fields";
import {
  createCaptureSink,
  createConsoleSink,
  createLogger,
  defaultScrub,
  type LogEntry,
} from "./log";

const fixedNow = () => "2026-06-25T18:00:00.000Z";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("defaultScrub", () => {
  it("passes safe fields through with their values", () => {
    const out = defaultScrub({ roomId: "!a:server", code: "Forbidden", count: 7 });
    expect(out).toEqual({ roomId: "!a:server", code: "Forbidden", count: 7 });
  });

  it("redacts unknown fields while preserving the key", () => {
    const out = defaultScrub({ password: "secret", token: "abc.def.ghi" });
    expect(out).toEqual({ password: "[redacted]", token: "[redacted]" });
  });

  it("mixes safe and unsafe fields correctly", () => {
    const out = defaultScrub({ roomId: "!a", password: "secret" });
    expect(out).toEqual({ roomId: "!a", password: "[redacted]" });
  });

  it("returns a fresh object so the caller's payload isn't mutated", () => {
    const input = { roomId: "!a", password: "x" };
    const out = defaultScrub(input);
    expect(out).not.toBe(input);
    expect(input.password).toBe("x");
  });

  it("safely handles a __proto__ key without polluting the output prototype", () => {
    // A caller-supplied OWN property named "__proto__" (as JSON.parse
    // produces, not the `{ __proto__: x }` literal syntax which would set
    // the prototype instead of creating a property) is a prototype-pollution
    // hazard if the scrubber uses plain `out[key] = …` — that invokes the
    // inherited __proto__ accessor's setter rather than creating a property.
    // defaultScrub uses defineProperty to install a real own data property.
    const payload: Record<string, unknown> = {};
    Object.defineProperty(payload, "__proto__", {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const out = defaultScrub(payload);

    // The redacted value lives on the output as a real own property.
    const desc = Object.getOwnPropertyDescriptor(out, "__proto__");
    expect(desc?.value).toBe("[redacted]");

    // The output's [[Prototype]] is unchanged — the attacker's value
    // never made it onto the prototype chain.
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);

    // And Object.prototype itself is not polluted.
    expect("polluted" in Object.prototype).toBe(false);
  });

  it("never lets an unsafe field's original value reach the output (property)", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.string(), fc.anything(), { minKeys: 1, maxKeys: 8 }),
        (payload) => {
          const out = defaultScrub(payload);
          for (const [key, value] of Object.entries(payload)) {
            if (!DEFAULT_SAFE_FIELDS.has(key)) {
              expect(out[key]).toBe("[redacted]");
            } else if (typeof value === "object" && value !== null) {
              // Safe object/array values are recursively scrubbed into a fresh
              // structure (nested unsafe keys redacted), so neither reference nor
              // deep equality holds — assert only that the field itself wasn't
              // wholesale-redacted.
              expect(out[key]).not.toBe("[redacted]");
            } else {
              // Safe scalar values pass through unchanged.
              expect(out[key]).toBe(value);
            }
          }
        },
      ),
    );
  });

  it("preserves every input key (no fields silently disappear)", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.anything()), (payload) => {
        const out = defaultScrub(payload);
        expect(Object.keys(out).sort()).toEqual(Object.keys(payload).sort());
      }),
    );
  });
});

describe("defaultScrub — recursive behavior", () => {
  it("recursively redacts unsafe nested keys under an allowlisted parent", () => {
    // `target` is allowlisted as a category for AuditTarget-shaped values,
    // but AuditTarget itself can carry a userId. The scrubber must redact
    // that even when reached transitively.
    const out = defaultScrub({
      target: { roomId: "!a:server", userId: "@alice:agency.gov" },
    });
    expect(out).toEqual({
      target: { roomId: "!a:server", userId: "[redacted]" },
    });
  });

  it("recursively scrubs object items inside an allowlisted array", () => {
    const out = defaultScrub({
      target: [{ roomId: "!a", userId: "@alice:server" }, { roomId: "!b" }],
    });
    expect(out).toEqual({
      target: [{ roomId: "!a", userId: "[redacted]" }, { roomId: "!b" }],
    });
  });

  it("redacts the whole value when the parent key is unsafe, even if nested keys would be safe", () => {
    const out = defaultScrub({
      payload: { roomId: "!a:server" },
    });
    expect(out).toEqual({ payload: "[redacted]" });
  });

  it("passes Date and Error through unchanged (sinks serialize them)", () => {
    const date = new Date(0);
    const error = new Error("boom");
    // Use ts and code (allowlisted) so the values reach the output.
    const out = defaultScrub({ ts: date, code: error });
    expect(out.ts).toBe(date);
    expect(out.code).toBe(error);
  });

  it("stops recursion past MAX_SCRUB_DEPTH to prevent stack overflow on adversarial input", () => {
    // Build a chain like { target: { target: { target: … { count: 1 } } } }
    // 20 levels deep — well past the 8-level limit.
    let nested: Record<string, unknown> = { count: 1 };
    for (let i = 0; i < 20; i++) {
      nested = { target: nested };
    }
    expect(() => defaultScrub(nested)).not.toThrow();
    const serialized = JSON.stringify(defaultScrub(nested));
    expect(serialized).toContain("[redacted: depth]");
  });

  it("depth-bounds nested array-of-array under an allowlisted key", () => {
    // Build [[[[…[1]]]]] 20 levels deep. Before the fix this would recurse
    // through every level without incrementing depth and either build a
    // 20-deep output or hit the V8 call stack limit on a larger input.
    let nested: unknown = 1;
    for (let i = 0; i < 20; i++) {
      nested = [nested];
    }
    expect(() => defaultScrub({ target: nested })).not.toThrow();
    const serialized = JSON.stringify(defaultScrub({ target: nested }));
    expect(serialized).toContain("[redacted: depth]");
  });
});

describe("defaultScrub — cycle detection", () => {
  it("flags a direct object self-cycle as cycle rather than walking to depth limit", () => {
    const node: Record<string, unknown> = { count: 1 };
    node.target = node;
    const out = defaultScrub({ target: node });
    const serialized = JSON.stringify(out);
    expect(serialized).toContain("[redacted: cycle]");
    expect(serialized).not.toContain("[redacted: depth]");
  });

  it("flags an indirect (mutual) object cycle", () => {
    const a: Record<string, unknown> = {};
    const b: Record<string, unknown> = {};
    a.target = b;
    b.target = a;
    const out = defaultScrub({ target: a });
    const serialized = JSON.stringify(out);
    expect(serialized).toContain("[redacted: cycle]");
    expect(serialized).not.toContain("[redacted: depth]");
  });

  it("flags an array self-cycle", () => {
    const arr: unknown[] = [];
    arr.push(arr);
    const out = defaultScrub({ target: arr });
    const serialized = JSON.stringify(out);
    expect(serialized).toContain("[redacted: cycle]");
  });

  it("does NOT flag a shared reference as a cycle (path-based detection, not 'seen anywhere')", () => {
    // `shared` appears in two SIBLING positions under target. This is a DAG,
    // not a cycle — both occurrences should be fully scrubbed.
    const shared = { roomId: "!shared:server" };
    const out = defaultScrub({
      target: { event: "x", source: shared, code: "ok" },
      source: shared, // also at the top level
    });
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain("[redacted: cycle]");
    // Both occurrences appear with the shared.roomId preserved.
    const count = (serialized.match(/!shared:server/g) ?? []).length;
    expect(count).toBe(2);
  });

  it("scrubs unrelated payloads in subsequent calls without bleed", () => {
    // Sanity that the per-call WeakSet doesn't leak state across calls.
    const a: Record<string, unknown> = {};
    a.target = a;
    const first = defaultScrub({ target: a });
    expect(JSON.stringify(first)).toContain("[redacted: cycle]");

    const second = defaultScrub({ target: { roomId: "!b:server" } });
    expect(JSON.stringify(second)).not.toContain("[redacted: cycle]");
  });
});

describe("createLogger", () => {
  it("scrubs the payload before writing to the sink", () => {
    const capture = createCaptureSink();
    const log = createLogger({ sinks: [capture], now: fixedNow });
    log.info({ roomId: "!a:server", password: "secret" }, "Sent");

    expect(capture.entries).toEqual<LogEntry[]>([
      {
        ts: "2026-06-25T18:00:00.000Z",
        level: "info",
        message: "Sent",
        payload: { roomId: "!a:server", password: "[redacted]" },
      },
    ]);
  });

  it("writes to every configured sink", () => {
    const a = createCaptureSink();
    const b = createCaptureSink();
    const log = createLogger({ sinks: [a, b], now: fixedNow });
    log.info({}, "hello");

    expect(a.entries).toHaveLength(1);
    expect(b.entries).toHaveLength(1);
  });

  it("supports a custom scrubber", () => {
    const capture = createCaptureSink();
    const log = createLogger({
      sinks: [capture],
      now: fixedNow,
      scrubber: (payload) => ({ ...payload, scrubbed: true }),
    });
    log.info({ roomId: "!a" }, "msg");

    expect(capture.entries[0]?.payload).toEqual({ roomId: "!a", scrubbed: true });
  });

  it("filters out entries below minLevel", () => {
    const capture = createCaptureSink();
    const log = createLogger({ sinks: [capture], now: fixedNow, minLevel: "warn" });
    log.debug({}, "ignored debug");
    log.info({}, "ignored info");
    log.warn({}, "kept warn");
    log.error({}, "kept error");

    expect(capture.entries.map((e) => e.level)).toEqual(["warn", "error"]);
  });

  it("includes the level on every entry", () => {
    const capture = createCaptureSink();
    const log = createLogger({ sinks: [capture], now: fixedNow });
    log.debug({}, "d");
    log.info({}, "i");
    log.warn({}, "w");
    log.error({}, "e");

    expect(capture.entries.map((e) => e.level)).toEqual(["debug", "info", "warn", "error"]);
  });

  it("uses the current ISO timestamp by default", () => {
    const capture = createCaptureSink();
    const before = Date.now();
    const log = createLogger({ sinks: [capture] });
    log.info({}, "now");
    const after = Date.now();

    const entryTs = Date.parse(capture.entries[0]?.ts ?? "");
    expect(entryTs).toBeGreaterThanOrEqual(before);
    expect(entryTs).toBeLessThanOrEqual(after);
  });
});

describe("createConsoleSink", () => {
  it("dispatches each level to the matching console method", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const sink = createConsoleSink();
    sink.write({ ts: "t", level: "debug", message: "d", payload: {} });
    sink.write({ ts: "t", level: "info", message: "i", payload: {} });
    sink.write({ ts: "t", level: "warn", message: "w", payload: {} });
    sink.write({ ts: "t", level: "error", message: "e", payload: {} });

    expect(debug).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledOnce();
  });

  it("writes one JSON line per entry", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const sink = createConsoleSink();
    sink.write({
      ts: "2026-06-25T18:00:00.000Z",
      level: "info",
      message: "hello",
      payload: { roomId: "!a" },
    });

    expect(info).toHaveBeenCalledWith(
      JSON.stringify({
        ts: "2026-06-25T18:00:00.000Z",
        level: "info",
        message: "hello",
        payload: { roomId: "!a" },
      }),
    );
  });
});

describe("createCaptureSink", () => {
  it("starts with an empty entries array", () => {
    expect(createCaptureSink().entries).toEqual([]);
  });

  it("appends every written entry in order", () => {
    const sink = createCaptureSink();
    sink.write({ ts: "1", level: "info", message: "a", payload: {} });
    sink.write({ ts: "2", level: "warn", message: "b", payload: {} });

    expect(sink.entries).toEqual([
      { ts: "1", level: "info", message: "a", payload: {} },
      { ts: "2", level: "warn", message: "b", payload: {} },
    ]);
  });
});
