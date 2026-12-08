import { InlineError } from "../primitives/InlineError";
import { Input } from "../primitives/Input";

/** Copy shared by every secret-confirm surface when the failure was transient. */
const TRANSIENT_MESSAGE = "Couldn’t reach the server. Check your connection and try again.";

/**
 * The two-branch error block every crypto secret-confirm surface renders: the
 * input-specific "that was wrong" message (when `invalidMessage` is set), then
 * the shared transient/network message (when `transient`). Kept in one place so
 * the transient copy doesn't drift across the recovery / reset / device-signout
 * dialogs (review RC3).
 */
export function SecretConfirmErrors({
  invalidMessage,
  transient,
  transientMessage = TRANSIENT_MESSAGE,
}: {
  invalidMessage: string | null;
  transient: boolean;
  /** Override the transient copy (e.g. the device dialog's action-specific line). */
  transientMessage?: string;
}) {
  return (
    <>
      {invalidMessage !== null && <InlineError>{invalidMessage}</InlineError>}
      {transient && <InlineError>{transientMessage}</InlineError>}
    </>
  );
}

/**
 * A secret-entry field (recovery passphrase / recovery key / password) with Enter-to-submit, the
 * invalid styling driven by either error kind, and the shared two-branch error
 * block below it. Used by the recovery-restore and reset dialogs, whose input +
 * errors are a contiguous block. (The devices dialog keeps its input inline with
 * the row's buttons and renders {@link SecretConfirmErrors} on its own.)
 */
export function SecretConfirmField({
  label,
  caption,
  type = "text",
  placeholder,
  value,
  disabled,
  invalidMessage,
  transient,
  onChange,
  onSubmit,
}: {
  /** Accessible name for the input. */
  label: string;
  /** Optional label line rendered above the input. */
  caption?: string;
  type?: "text" | "password";
  placeholder?: string;
  value: string;
  disabled: boolean;
  /** The input-specific error copy, or null when the input wasn't the problem. */
  invalidMessage: string | null;
  /** Whether a transient/network failure occurred. */
  transient: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
}) {
  const field = (
    <Input
      aria-label={label}
      type={type}
      {...(placeholder !== undefined ? { placeholder } : {})}
      value={value}
      invalid={invalidMessage !== null || transient}
      disabled={disabled}
      onChange={(e) => {
        onChange(e.target.value);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") onSubmit();
      }}
    />
  );

  return (
    <>
      {caption !== undefined ? (
        <div className="flex flex-col gap-1 text-sm">
          <span className="text-fg-muted">{caption}</span>
          {field}
        </div>
      ) : (
        field
      )}
      <SecretConfirmErrors invalidMessage={invalidMessage} transient={transient} />
    </>
  );
}
