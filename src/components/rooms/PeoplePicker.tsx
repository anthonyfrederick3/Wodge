import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, RefObject } from "react";
import { createPortal } from "react-dom";
import { useUserSearch } from "../../hooks/search/useUserSearch";
import { Avatar } from "../primitives/Avatar";
import { Input } from "../primitives/Input";

/** Wait this long after the last keystroke before searching. */
const DEBOUNCE_MS = 200;

/** Invite lists are split on commas and whitespace (as `parseInviteList` does). */
const SEPARATOR = /[\s,]+/;

/**
 * The part of the field being typed: the whole value, or with `multiple` the
 * text after the last separator.
 */
function currentToken(value: string, multiple: boolean): string {
  if (!multiple) return value.trim();
  const parts = value.split(SEPARATOR);
  return parts[parts.length - 1] ?? "";
}

/** The DOM id of suggestion `index`, for `aria-activedescendant`. */
function optionId(listId: string, index: number): string {
  return `${listId}-${String(index)}`;
}

/** Where the suggestion list goes on screen: just under the field, as wide. */
interface Anchor {
  top: number;
  left: number;
  width: number;
}

/**
 * Tracks the field's position while the list is open. The list is drawn in its
 * own layer on `document.body` (see below), so it follows the field by hand
 * through scrolling and resizing.
 */
function useAnchor(target: RefObject<HTMLElement | null>, active: boolean): Anchor | null {
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  useLayoutEffect(() => {
    if (!active) return undefined;
    const update = () => {
      const el = target.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setAnchor({ top: r.bottom + 4, left: r.left, width: r.width });
    };
    update();
    // Capture: a scroll in any container (a dialog body, the rail) moves the field.
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [target, active]);
  return active ? anchor : null;
}

/** Replace the token being typed with `userId`. */
function withPicked(value: string, userId: string, multiple: boolean): string {
  if (!multiple) return userId;
  const token = currentToken(value, true);
  return `${value.slice(0, value.length - token.length)}${userId}, `;
}

/**
 * A text field for a user id that suggests people as you type, so nobody has
 * to know a username exactly. Typing "ali" offers Alice Smith (@asmith:server);
 * picking her puts her user id in the field. The caller's form and submit are
 * unchanged: the field still holds plain user ids, and typing a full id without
 * picking still works.
 *
 * With `multiple`, the field holds a comma-separated list (the channel invite
 * fields) and suggestions follow the name currently being typed; picking one
 * appends `, ` ready for the next.
 *
 * Keyboard: Down/Up move through the suggestions, Enter picks the highlighted
 * one (otherwise Enter submits the form as before), Escape closes the list.
 */
export function PeoplePicker({
  value,
  onChange,
  multiple = false,
  placeholder,
  ariaLabel,
  disabled,
  invalid,
  className = "",
  inputClassName = "",
}: {
  value: string;
  onChange: (next: string) => void;
  multiple?: boolean;
  placeholder?: string;
  ariaLabel: string;
  disabled?: boolean;
  invalid?: boolean;
  /** Classes for the wrapper (it takes the input's place in a flex row). */
  className?: string;
  inputClassName?: string;
}) {
  const listId = useId();
  const token = currentToken(value, multiple);
  const [debounced, setDebounced] = useState(token);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(token);
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [token]);

  const search = useUserSearch(debounced);
  // Suggestions only for the text actually in the field: an emptied field
  // must not keep showing the previous term's people.
  const people = token.trim() !== "" ? (search.data ?? []) : [];
  const expanded = open && !disabled && people.length > 0;
  const field = useRef<HTMLDivElement>(null);
  const anchor = useAnchor(field, expanded);
  const activeIndex = active < people.length ? active : -1;

  const pick = (userId: string) => {
    onChange(withPicked(value, userId, multiple));
    setActive(-1);
    setOpen(false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape" && expanded) {
      // Close the list without also closing a dialog the field sits in.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setActive(-1);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (people.length === 0) return;
      e.preventDefault();
      setOpen(true);
      const step = e.key === "ArrowDown" ? 1 : -1;
      // Positions -1 (nothing highlighted, the typed text) through the last
      // person, wrapping at both ends.
      const slots = people.length + 1;
      setActive((i) => {
        const from = i < people.length ? i : -1;
        return ((((from + 1 + step) % slots) + slots) % slots) - 1;
      });
      return;
    }
    const highlighted = expanded ? people[activeIndex] : undefined;
    if (e.key === "Enter" && highlighted !== undefined) {
      // Pick the highlighted person instead of submitting the form.
      e.preventDefault();
      pick(highlighted.userId);
    }
  };

  return (
    <div ref={field} className={className}>
      <Input
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
          setActive(-1);
        }}
        onFocus={() => {
          setOpen(true);
        }}
        onBlur={() => {
          setOpen(false);
          setActive(-1);
        }}
        onKeyDown={onKeyDown}
        role="combobox"
        aria-label={ariaLabel}
        aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={listId}
        {...(expanded && activeIndex >= 0
          ? { "aria-activedescendant": optionId(listId, activeIndex) }
          : {})}
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder ?? ""}
        disabled={disabled ?? false}
        invalid={invalid ?? false}
        className={`w-full ${inputClassName}`}
      />
      {/* In its own layer on <body>, above dialogs (z-50): these fields sit in
          dialogs and narrow panels whose scrolling bodies would otherwise cut
          the list off. It stays in this component's React tree, so a dialog's
          backdrop click and Escape handling treat it as part of the dialog. */}
      {expanded &&
        anchor !== null &&
        createPortal(
          <ul
            id={listId}
            role="listbox"
            aria-label="Suggested people"
            style={{ top: anchor.top, left: anchor.left, width: anchor.width }}
            className="fixed z-[60] max-h-64 overflow-y-auto rounded-md border border-border bg-surface py-1 shadow-lg"
          >
            {people.map((p, i) => (
              // The field keeps the keyboard (Down/Up/Enter, above); these rows
              // take the pointer. mousedown is cancelled so the field keeps focus
              // and its blur doesn't close the list before the click lands.
              // eslint-disable-next-line jsx-a11y/click-events-have-key-events
              <li
                key={p.userId}
                id={optionId(listId, i)}
                role="option"
                aria-selected={i === activeIndex}
                onMouseDown={(e) => {
                  e.preventDefault();
                }}
                onClick={() => {
                  pick(p.userId);
                }}
                onMouseEnter={() => {
                  setActive(i);
                }}
                className={`flex cursor-pointer items-center gap-2 px-3 py-1.5 ${
                  i === activeIndex ? "bg-surface-muted" : ""
                }`}
              >
                <Avatar name={p.displayName} size="sm" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-fg">{p.displayName}</span>
                  <span className="block truncate text-xs text-fg-muted">{p.userId}</span>
                </span>
              </li>
            ))}
          </ul>,
          document.body,
        )}
    </div>
  );
}
