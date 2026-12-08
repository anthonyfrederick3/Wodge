import { useEffect, useRef, useState } from "react";
import type { SearchQueryDTO } from "@chat/contracts/dtos/search";
import { useSearch } from "../../hooks/search/useSearch";
import { formatRelative } from "../../lib/relative-time";
import { Button } from "../primitives/Button";
import { Input } from "../primitives/Input";
import { SearchResultsList } from "./SearchResultsList";

/**
 * In-room message search. Mobile: a full-screen overlay over the room view
 * (like Room-info); desktop (md+): a static side panel. Live-filters this room's
 * loaded messages as you type; picking a result hands its event id to `onJump`
 * (the room view scrolls to it). MVP scope is the loaded timeline window — full
 * history search lands with a real index in a later milestone.
 */
export function RoomMessageSearch({
  roomId,
  onClose,
  onJump,
}: {
  roomId: string;
  onClose: () => void;
  onJump: (eventId: string) => void;
}) {
  const [term, setTerm] = useState("");
  const trimmed = term.trim();
  // Focus the field when the overlay opens (the point of opening search), done
  // programmatically rather than via autoFocus per jsx-a11y.
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    panelRef.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
  }, []);
  const query: SearchQueryDTO | null =
    trimmed === "" ? null : { raw: trimmed, scope: { kind: "room", id: roomId }, sort: "recent" };
  const results = useSearch(query);

  return (
    <aside
      ref={panelRef}
      aria-label="Search messages"
      className="absolute inset-0 z-20 flex w-full flex-col border-border bg-surface md:static md:z-auto md:w-96 md:shrink-0 md:border-l"
    >
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <Input
          type="search"
          value={term}
          onChange={(e) => {
            setTerm(e.target.value);
          }}
          placeholder="Search messages…"
          aria-label="Search messages"
          className="min-w-0"
        />
        <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close search">
          ✕
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {trimmed === "" ? (
          <p className="px-3 py-3 text-sm text-fg-muted">Search this room’s loaded messages.</p>
        ) : (
          <SearchResultsList
            results={results}
            fallbackTerm={trimmed}
            onSelect={(hit) => {
              onJump(hit.eventId);
            }}
            // In-room: the SENDER is the primary label (the room is implicit).
            renderMeta={(hit) => (
              <span className="flex items-center gap-2 text-xs text-fg-muted">
                <span className="truncate font-medium text-fg">{hit.senderDisplayName}</span>
                <span className="shrink-0">{formatRelative(hit.ts)}</span>
              </span>
            )}
            rowPaddingClassName="px-3"
            noticeClassName="px-3 pb-1 pt-2"
            asyncClassName="px-3 py-3 text-sm"
          />
        )}
      </div>
    </aside>
  );
}
