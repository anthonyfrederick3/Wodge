import { useState } from "react";
import { parseInviteList } from "../../lib/format";
import { Button } from "../primitives/Button";
import { InlineError } from "../primitives/InlineError";
import { Input } from "../primitives/Input";
import { PeoplePicker } from "./PeoplePicker";
import { VisibilityToggle, type Visibility } from "../primitives/VisibilityToggle";

/** The create mutation a {@link CreateEntityForm} drives (room or space). */
interface CreateMutation<T> {
  mutate: (
    input: { name: string; visibility: Visibility; invite: string[]; encrypted?: boolean },
    options: { onSuccess: (result: T) => void },
  ) => void;
  isPending: boolean;
  isError: boolean;
  error: { message: string } | null;
}

/**
 * Shared create-form shell for a room or a space — a name, the Private/Public
 * toggle + helper text, an optional comma-separated invite list, and a submit.
 * On success it clears the fields and hands the created entity to `onCreated`.
 * {@link NewRoomForm} / {@link NewSpaceForm} are thin wrappers supplying the
 * create hook plus the noun-specific copy (rooms and spaces are unencrypted in
 * MVP; E2EE is a later milestone).
 */
export function CreateEntityForm<T>({
  create,
  nameLabel,
  submitLabel,
  privateHint,
  publicHint,
  showEncryptionToggle = false,
  encryptionReady = false,
  onCreated,
}: {
  create: CreateMutation<T>;
  nameLabel: string;
  submitLabel: string;
  privateHint: string;
  publicHint: string;
  /** Show the "encrypt this room" checkbox at all (rooms yes, spaces no). */
  showEncryptionToggle?: boolean;
  /**
   * Whether the account's E2EE is set up enough to create an encrypted room. When
   * false the toggle still renders (so the option is discoverable) but is disabled
   * with a hint — rather than hidden, which reads as "encryption isn't a thing".
   */
  encryptionReady?: boolean;
  onCreated: (result: T) => void;
}) {
  const [name, setName] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("private");
  const [invite, setInvite] = useState("");
  const [encrypted, setEncrypted] = useState(false);
  const trimmed = name.trim();

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!trimmed || create.isPending) return;
        create.mutate(
          {
            name: trimmed,
            visibility,
            invite: parseInviteList(invite),
            // Only send `encrypted` when the toggle is actually usable.
            ...(showEncryptionToggle && encryptionReady ? { encrypted } : {}),
          },
          {
            onSuccess: (result) => {
              setName("");
              setInvite("");
              setEncrypted(false);
              onCreated(result);
            },
          },
        );
      }}
    >
      <Input
        value={name}
        onChange={(e) => {
          setName(e.target.value);
        }}
        placeholder={nameLabel}
        aria-label={nameLabel}
        invalid={create.isError}
      />

      <VisibilityToggle value={visibility} onChange={setVisibility} />
      <p className="px-1 text-xs text-fg-muted">
        {visibility === "private" ? privateHint : publicHint}
      </p>

      <PeoplePicker
        multiple
        value={invite}
        onChange={setInvite}
        placeholder="Invite people (type a name; comma-separated)"
        ariaLabel="Invite people"
      />

      {showEncryptionToggle && (
        <label className="flex items-start gap-2 px-1 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={encrypted && encryptionReady}
            disabled={!encryptionReady}
            onChange={(e) => {
              setEncrypted(e.target.checked);
            }}
          />
          <span className={encryptionReady ? undefined : "text-fg-muted"}>
            Encrypt this room
            <span className="block text-xs text-fg-muted">
              {encryptionReady
                ? "End-to-end encrypted. Can’t be turned off later, and encrypted rooms aren’t server-searchable."
                : "Finish setting up encryption on your account first — you need it to send in an encrypted room. You can turn encryption on from the room’s settings later."}
            </span>
          </span>
        </label>
      )}

      <Button type="submit" disabled={!trimmed || create.isPending}>
        {create.isPending ? "Creating…" : submitLabel}
      </Button>
      {create.error !== null && <InlineError>{create.error.message}</InlineError>}
    </form>
  );
}
