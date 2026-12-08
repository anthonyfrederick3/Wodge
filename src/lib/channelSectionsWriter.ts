import { applyMutation } from "./channelSectionsStore";
import type { ChannelSectionsStore } from "./channelSections";

export interface WriterDeps {
  read: () => Promise<unknown>;
  /** Persist `content`, fenced to `expectedUserId` — the account that owned the batch. */
  write: (content: Record<string, unknown>, expectedUserId: string | null) => Promise<void>;
  currentUserId: () => string | null;
  debounceMs?: number;
  maxRetries?: number;
  backoffMs?: (attempt: number) => number;
  onError?: (e: unknown) => void;
}

type Mutation = (s: ChannelSectionsStore) => ChannelSectionsStore;

interface Pending {
  fn: Mutation;
  owner: string | null;
  resolve: () => void;
  reject: (e: unknown) => void;
}

/**
 * Serialized, debounced, session-fenced writer for the channel-sections
 * account-data blob. Account data has no server-side CAS, so simultaneous
 * writes from two devices resolve as whole-request last-write-wins — accepted by
 * design for a personal ordering (see the design spec's risk table). Within a
 * device, every attempt does a fresh read-modify-write; because the mutations
 * are idempotent by category id, a retry after an ambiguously-successful write
 * re-applies harmlessly.
 */
export function createChannelSectionsWriter(deps: WriterDeps) {
  const debounceMs = deps.debounceMs ?? 1000;
  // guard a non-finite maxRetries (Infinity/NaN) that would let a failing write retry forever
  const maxRetries =
    typeof deps.maxRetries === "number" && Number.isInteger(deps.maxRetries) && deps.maxRetries >= 0
      ? deps.maxRetries
      : 3;
  const backoffMs = deps.backoffMs ?? ((a: number) => a * 10);

  let buffer: Pending[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;

  function schedule(): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, debounceMs);
  }

  async function flush(): Promise<void> {
    // one flush at a time; loop-recheck after waking (a prior flush may have restarted one)
    while (running) {
      await running;
    }
    if (buffer.length === 0) return;

    const owner = buffer[0]?.owner ?? null;
    const all = buffer;
    buffer = []; // take the buffer atomically
    // a single write targets ONE account; mutations enqueued under a different
    // account (across a switch) are dropped, never misrouted into `owner`
    const batch = all.filter((p) => p.owner === owner);
    for (const p of all) if (p.owner !== owner) p.resolve();

    running = (async () => {
      let attempt = 0;
      for (;;) {
        if (deps.currentUserId() !== owner) return; // session fence (live), each attempt
        try {
          const raw = await deps.read(); // read-modify-write: fresh read EVERY attempt
          let cur: unknown = raw;
          let content: Record<string, unknown> | null = null;
          for (const item of batch) {
            const res = applyMutation(cur, item.fn);
            if (res.readOnly) return; // newer schema → drop, never overwrite
            cur = res.content;
            content = res.content;
          }
          if (content === null) return;
          if (deps.currentUserId() !== owner) return; // account switched during the read
          await deps.write(content, owner); // fenced: the data layer rejects if the account moved
          return;
        } catch (e) {
          attempt += 1;
          if (attempt > maxRetries) throw e; // exhausted → propagate to onError/reject
          await new Promise((r) => setTimeout(r, backoffMs(attempt)));
        }
      }
    })();

    try {
      await running;
      for (const p of batch) p.resolve();
    } catch (e) {
      // settle waiters FIRST, so a throwing onError can never strand them
      for (const p of batch) p.reject(e);
      try {
        deps.onError?.(e);
      } catch {
        /* onError must not break the writer */
      }
    } finally {
      running = null;
      if (buffer.length > 0) schedule(); // drain anything enqueued mid-flush
    }
  }

  return {
    enqueue(fn: Mutation): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        buffer.push({ fn, owner: deps.currentUserId(), resolve, reject });
        schedule();
      });
    },
    flush,
    pending(): number {
      return buffer.length;
    },
  };
}
