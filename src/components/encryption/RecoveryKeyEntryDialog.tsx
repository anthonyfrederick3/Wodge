import { useId, useState, type SVGProps } from "react";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { Input } from "../primitives/Input";
import { SecretConfirmErrors, SecretConfirmField } from "./SecretConfirmField";

/**
 * Shared inline-SVG attributes for the local show/hide icons — mirrors the house
 * icon base (1em/currentColor, `aria-hidden`) so the toggle inherits the button's
 * size and color and carries no accessible name of its own (the button's
 * `aria-label` names it). Kept local so the dialog stays self-contained (the same
 * pair lives in {@link PassphraseField}, which owns the setup-side strength meter
 * this recovery surface deliberately does NOT reuse).
 */
const iconBase: SVGProps<SVGSVGElement> = {
  width: "1em",
  height: "1em",
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
};

/** Open eye — the passphrase is currently hidden; click to reveal it. */
function EyeIcon() {
  return (
    <svg {...iconBase}>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

/** Struck-through eye — the passphrase is currently visible; click to hide it. */
function EyeOffIcon() {
  return (
    <svg {...iconBase}>
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c6.5 0 10 7 10 7a13.2 13.2 0 0 1-1.67 2.68" />
      <path d="M6.61 6.61A13.5 13.5 0 0 0 2 12s3.5 7 10 7a9.12 9.12 0 0 0 5.4-1.6" />
      <line x1="2" y1="2" x2="22" y2="22" />
    </svg>
  );
}

/**
 * The new-device restore surface (E2EE): a passphrase-first flow to cross-sign
 * this device and restore encrypted history. Presentational — the restore
 * mutation lives in `useRecoveryKeySetup` so sign-out can be blocked while it
 * runs. The primary field is the **recovery passphrase**; an "Advanced" toggle
 * swaps in the base58 **recovery key** escrow field. Both route to the same
 * `onRestore(secret)` — the data layer tries passphrase-then-base58, so the
 * component never has to decide which the user typed. Dismiss ("Not now") is
 * disabled mid-restore and reachable again from the account menu. A wrong secret
 * vs a transient failure get different copy.
 */
export function RecoveryKeyEntryDialog({
  onRestore,
  restoring,
  errorKind,
  onDismiss,
  onLostCode,
  canReset,
}: {
  onRestore: (secret: string) => void;
  restoring: boolean;
  errorKind: "code" | "transient" | null;
  onDismiss: () => void;
  onLostCode: () => void;
  /** Show the "Lost your recovery passphrase?" reset path when a safe reset flow exists. */
  canReset: boolean;
}) {
  // ONE secret buffer across both modes: `onRestore` accepts either shape, so the
  // only thing the toggle changes is how the field looks (masked passphrase vs.
  // visible base58 key) and its copy — not where the value goes.
  const [secret, setSecret] = useState("");
  const [useRecoveryKey, setUseRecoveryKey] = useState(false);
  const [visible, setVisible] = useState(false);
  const passphraseId = useId();
  const trimmed = secret.trim();

  const submit = (): void => {
    if (trimmed === "" || restoring) return;
    onRestore(trimmed);
  };

  const swapMode = (): void => {
    // Clear on swap so a masked passphrase never lingers in the now-visible key
    // field (or vice versa), and reset the reveal toggle to hidden.
    setUseRecoveryKey((v) => !v);
    setSecret("");
    setVisible(false);
  };

  const transient = errorKind === "transient";
  const invalidMessage =
    errorKind === "code"
      ? useRecoveryKey
        ? "That recovery key didn’t work — check it and try again."
        : "That passphrase didn’t work — check it and try again."
      : null;

  return (
    <Dialog
      open
      onClose={() => {
        if (!restoring) onDismiss();
      }}
      title="Restore your encrypted messages"
    >
      <div className="flex flex-col gap-3">
        <p className="text-sm text-fg-muted">
          {useRecoveryKey
            ? "Enter your recovery key — the long backup code you saved when you set up encryption. It’s never sent to the server."
            : "Enter your recovery passphrase to unlock your encrypted history on this device. It’s never sent to the server."}
        </p>

        {useRecoveryKey ? (
          /* Dialog auto-focuses the first field on open, so no autoFocus needed. */
          <SecretConfirmField
            label="Recovery key"
            placeholder="EsTx xxxx xxxx …"
            value={secret}
            disabled={restoring}
            invalidMessage={invalidMessage}
            transient={transient}
            onChange={setSecret}
            onSubmit={submit}
          />
        ) : (
          <div className="flex flex-col gap-2">
            <label htmlFor={passphraseId} className="text-sm font-medium">
              Recovery passphrase
            </label>
            <div className="relative">
              <Input
                id={passphraseId}
                type={visible ? "text" : "password"}
                autoComplete="off"
                value={secret}
                disabled={restoring}
                invalid={invalidMessage !== null || transient}
                className="pr-11"
                onChange={(e) => {
                  setSecret(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") submit();
                }}
              />
              <button
                type="button"
                aria-label={visible ? "Hide passphrase" : "Show passphrase"}
                aria-pressed={visible}
                disabled={restoring}
                className="absolute inset-y-0 right-0 flex items-center rounded-r-md px-3 text-fg-muted transition-colors hover:text-fg disabled:opacity-60"
                onClick={() => {
                  setVisible((v) => !v);
                }}
              >
                {visible ? <EyeOffIcon /> : <EyeIcon />}
              </button>
            </div>
            <SecretConfirmErrors invalidMessage={invalidMessage} transient={transient} />
          </div>
        )}

        <div className="flex gap-2">
          <Button onClick={submit} disabled={trimmed === "" || restoring}>
            {restoring ? "Restoring…" : "Restore"}
          </Button>
          <Button variant="ghost" onClick={onDismiss} disabled={restoring}>
            Not now
          </Button>
        </div>

        <button
          type="button"
          className="self-start text-xs text-fg-muted underline hover:text-fg disabled:no-underline disabled:opacity-60"
          onClick={swapMode}
          disabled={restoring}
        >
          {useRecoveryKey
            ? "Use your recovery passphrase instead"
            : "Advanced: use a recovery key instead"}
        </button>

        {canReset && (
          <button
            type="button"
            className="self-start text-xs text-fg-muted underline hover:text-fg disabled:no-underline disabled:opacity-60"
            onClick={onLostCode}
            disabled={restoring}
          >
            Lost your recovery passphrase?
          </button>
        )}
      </div>
    </Dialog>
  );
}
