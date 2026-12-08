import { useState } from "react";
import type { PublicRoomDTO, RoomDTO } from "@chat/contracts/dtos/rooms";
import { useJoinRoom } from "../../hooks/rooms/useMembership";
import { memberCount } from "../../lib/format";
import { Button } from "../primitives/Button";
import { InlineError } from "../primitives/InlineError";
import { Input } from "../primitives/Input";

/**
 * The subset of a directory-search query result this component needs. A
 * `useQuery` result satisfies it structurally, so the search hooks can be passed
 * straight through as `useResults`.
 */
export interface DirectoryResults {
  isLoading: boolean;
  isError: boolean;
  error: { message: string } | null;
  data: PublicRoomDTO[] | undefined;
  refetch: () => void;
}

/**
 * The noun this search is branded with. All visible copy derives from
 * `${noun}s` (placeholder, aria-label, empty/error states), so a new noun needs
 * no per-branch handling here — only a regular plural. "channel" and "room" are
 * the same thing on the wire (a space is a room too); the Home rail brands them
 * "Channels" while Spaces still contain "rooms".
 */
type Noun = "room" | "space" | "channel";

/**
 * Shared public-directory search UI: a submit-driven box, a results list with a
 * per-row Join, and an empty-state direct-join fallback. Rooms and spaces are
 * the same thing on the wire (a space is a room), so {@link RoomSearch} and
 * {@link SpaceSearch} are thin wrappers over this — the only differences are the
 * search hook, the noun used in copy, and what happens after a successful join.
 *
 * `useResults` is the directory search hook (called with the submitted term).
 * `onJoined` receives the joined `RoomDTO`; it returns `null` on success (e.g.
 * after navigating) or an inline error string to show instead — the space
 * wrapper uses the return to reject a join that turned out to be a plain room.
 */
export function DirectorySearch({
  noun,
  useResults,
  onJoined,
}: {
  noun: Noun;
  useResults: (submitted: string) => DirectoryResults;
  onJoined: (joined: RoomDTO) => string | null;
}) {
  const [term, setTerm] = useState("");
  // The submitted query drives the search; typing alone doesn't fetch.
  const [submitted, setSubmitted] = useState("");
  const results = useResults(submitted);
  const plural = `${noun}s`;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <form
        className="flex min-w-0 gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const next = term.trim();
          if (next === submitted) {
            results.refetch();
          } else {
            setSubmitted(next);
          }
        }}
      >
        <Input
          value={term}
          onChange={(e) => {
            setTerm(e.target.value);
          }}
          placeholder={`Search ${plural}…`}
          aria-label={`Search public ${plural}`}
          // min-w-0 lets the input shrink in this flex row; without it the
          // input's intrinsic ~20ch min-width forces the rail to overflow.
          className="min-w-0 flex-1"
        />
        <Button type="submit" disabled={!term.trim()} className="shrink-0">
          Search
        </Button>
      </form>
      {submitted !== "" && (
        <Results
          query={submitted}
          noun={noun}
          isLoading={results.isLoading}
          isError={results.isError}
          errorMessage={results.error?.message}
          items={results.data ?? []}
          onJoined={onJoined}
        />
      )}
    </div>
  );
}

function Results({
  query,
  noun,
  isLoading,
  isError,
  errorMessage,
  items,
  onJoined,
}: {
  query: string;
  noun: Noun;
  isLoading: boolean;
  isError: boolean;
  errorMessage: string | undefined;
  items: PublicRoomDTO[];
  onJoined: (joined: RoomDTO) => string | null;
}) {
  if (isLoading) {
    return (
      <p className="text-sm text-fg-muted" aria-live="polite">
        Searching…
      </p>
    );
  }
  if (isError) {
    return (
      <p className="text-sm text-danger" role="alert">
        Couldn't search {noun}s{errorMessage ? `: ${errorMessage}` : ""}
      </p>
    );
  }
  if (items.length === 0) {
    // Nothing in the directory. Direct join only makes sense for an explicit
    // Matrix room id/alias; a display name like "General" is not joinable on the
    // wire and guessing "#General:server" gives a misleading not-found error.
    return <DirectJoin query={query} noun={noun} onJoined={onJoined} />;
  }
  return (
    <ul className="flex flex-col divide-y divide-border rounded-lg border border-border bg-surface">
      {items.map((item) => (
        <li key={item.id}>
          <DirectoryResult item={item} onJoined={onJoined} />
        </li>
      ))}
    </ul>
  );
}

/**
 * Join button owning the join mutation: pending label, the inline (friendly)
 * mutation error, and a post-join error from `onJoined` (e.g. "that's a room,
 * not a space"). Shared by directory results and the direct-join fallback so the
 * join flow lives in one place.
 */
function JoinButton({
  idOrAlias,
  onJoined,
  label = "Join",
}: {
  idOrAlias: string;
  onJoined: (joined: RoomDTO) => string | null;
  label?: string;
}) {
  const join = useJoinRoom();
  const [postError, setPostError] = useState<string | null>(null);
  return (
    <div className="flex shrink-0 flex-col gap-1">
      <Button
        variant="secondary"
        size="sm"
        disabled={join.isPending}
        onClick={() => {
          setPostError(null);
          join.mutate(
            { idOrAlias },
            {
              onSuccess: (joined) => {
                setPostError(onJoined(joined));
              },
            },
          );
        }}
      >
        {join.isPending ? "Joining…" : label}
      </Button>
      {join.isError && <InlineError>{join.error.message}</InlineError>}
      {postError !== null && <InlineError>{postError}</InlineError>}
    </div>
  );
}

/**
 * Empty-results fallback: join the typed room id/alias directly. Covers unlisted
 * rooms/spaces when the user has the actual Matrix reference. Bare display names
 * are intentionally not offered: aliases are hidden/randomized in this app, and
 * a room inside a space may only be discoverable through that space's suggested
 * rooms.
 */
function DirectJoin({
  query,
  noun,
  onJoined,
}: {
  query: string;
  noun: Noun;
  onJoined: (joined: RoomDTO) => string | null;
}) {
  const canDirectJoin = isMatrixRoomRef(query);
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-fg-muted">
        No {noun}s found for “{query}”.
      </p>
      {canDirectJoin ? (
        <JoinButton idOrAlias={query} onJoined={onJoined} label={`Join “${query}” directly`} />
      ) : (
        <p className="text-xs text-fg-muted">
          To join directly, enter a Matrix room id or alias. Rooms suggested by a space appear
          inside that space.
        </p>
      )}
    </div>
  );
}

function isMatrixRoomRef(value: string): boolean {
  return /^[!#][^:\s]+:.+$/.test(value.trim());
}

function DirectoryResult({
  item,
  onJoined,
}: {
  item: PublicRoomDTO;
  onJoined: (joined: RoomDTO) => string | null;
}) {
  return (
    <div className="flex items-center gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{item.name}</div>
        {item.topic !== undefined && (
          <div className="truncate text-xs text-fg-muted">{item.topic}</div>
        )}
        <div className="text-xs text-fg-muted">{memberCount(item.memberCount)}</div>
      </div>
      {/* Join by id, not the alias: the id is always present and reliably
          joinable for a directory result, whereas a canonical_alias can be
          stale / case-mismatched (e.g. "#Public:localhost" → "No room found"). */}
      <JoinButton idOrAlias={item.id} onJoined={onJoined} />
    </div>
  );
}
