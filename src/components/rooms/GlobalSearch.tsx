import { useState } from "react";
import type { SearchQueryDTO } from "@chat/contracts/dtos/search";
import { useSearch } from "../../hooks/search/useSearch";
import { formatRelative } from "../../lib/relative-time";
import { Input } from "../primitives/Input";
import { SearchResultsList } from "./SearchResultsList";

/**
 * Cross-room message search (rendered inside a Dialog, which supplies the title,
 * close, and initial focus). Searches all the user's rooms via the `global`
 * scope; each hit shows its room + sender. Picking a hit hands its room id and
 * matched event id to `onSelect` (the shell opens that room and scrolls to the
 * message). Scope is the loaded timeline window — a full-history index (and
 * jumps into deep history) lands later.
 */
export function GlobalSearch({
  onSelect,
}: {
  /** Picking a hit hands back its room id and the matched event id (jump target). */
  onSelect: (roomId: string, eventId: string) => void;
}) {
  const [term, setTerm] = useState("");
  const trimmed = term.trim();
  const query: SearchQueryDTO | null =
    trimmed === "" ? null : { raw: trimmed, scope: { kind: "global" }, sort: "recent" };
  const results = useSearch(query);

  return (
    <div className="flex min-h-0 flex-col gap-2">
      <Input
        type="search"
        value={term}
        onChange={(e) => {
          setTerm(e.target.value);
        }}
        placeholder="Search all messages…"
        aria-label="Search messages"
        className="text-sm"
      />

      {trimmed === "" ? (
        <p className="px-1 py-2 text-sm text-fg-muted">Search your rooms’ loaded messages.</p>
      ) : (
        <SearchResultsList
          results={results}
          fallbackTerm={trimmed}
          onSelect={(hit) => {
            onSelect(hit.roomId, hit.eventId);
          }}
          // Cross-room: the ROOM is the primary label, then sender · time.
          renderMeta={(hit) => (
            <span className="flex items-center gap-1.5 text-xs text-fg-muted">
              <span className="truncate font-medium text-fg">{hit.roomName}</span>
              <span aria-hidden="true">·</span>
              <span className="truncate">{hit.senderDisplayName}</span>
              <span aria-hidden="true">·</span>
              <span className="shrink-0">{formatRelative(hit.ts)}</span>
            </span>
          )}
          listClassName="-mx-1 max-h-96 overflow-y-auto"
        />
      )}
    </div>
  );
}
