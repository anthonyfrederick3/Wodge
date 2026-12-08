import { useId, useState } from "react";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { Input } from "../primitives/Input";
import { ChevronRightIcon } from "../primitives/icons";
import { PassphraseField } from "./PassphraseField";

/**
 * First-run E2EE setup (M5 → passphrase migration): the blocking "Create a
 * recovery passphrase" surface. Replaces the old invisible auto-bootstrap +
 * "save this random code" moment. The user chooses a passphrase (gated by the
 * shared strength meter) and confirms it; on submit the caller runs
 * `bootstrapEncryption(passphrase)`, which derives Secret Storage from the
 * passphrase. The everyday user just remembers the passphrase — the high-entropy
 * base58 escrow the bootstrap returns is tucked behind an "Advanced" disclosure
 * (collapsed by default) for the rare admin-mediated recovery path.
 *
 * Presentational: the mutation lives in `useRecoveryKeySetup` so sign-out can be
 * blocked while it runs (and while the escrow is on screen). Errors surface
 * inline with a retry. The dialog is dismissible ("Not now") until it succeeds;
 * once the passphrase is set it becomes non-dismissible so the escrow moment
 * can't be lost by an accidental backdrop click — only "Done" closes it.
 */
export function PassphraseSetupDialog({
  userInputs,
  onSubmit,
  submitting,
  errorKind,
  succeeded,
  recoveryKey,
  onDone,
  onDismiss,
}: {
  /** Context strings (e.g. the user id) the passphrase must not resemble. */
  userInputs?: string[];
  /** Run the bootstrap with the chosen passphrase. */
  onSubmit: (passphrase: string) => void;
  /** The bootstrap mutation is in flight. */
  submitting: boolean;
  /** Classify the last bootstrap failure so the copy can vary; null if none. */
  errorKind: "input" | "transient" | null;
  /** The bootstrap succeeded this session — switch to the escrow/"Done" view. */
  succeeded: boolean;
  /** The returned base58 escrow key, shown only under "Advanced"; null pre-success. */
  recoveryKey: string | null;
  /** Acknowledge + close once the passphrase is set. */
  onDone: () => void;
  /** Defer setup ("Not now") — reachable again from the account menu. */
  onDismiss: () => void;
}) {
  const confirmId = useId();
  const mismatchId = useId();
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [acceptable, setAcceptable] = useState(false);
  const [revealKey, setRevealKey] = useState(false);
  const [copied, setCopied] = useState(false);

  // The confirm must match exactly; an empty confirm isn't a "mismatch" (no red
  // yet), it just leaves submit disabled.
  const matches = confirm.length > 0 && confirm === passphrase;
  const showMismatch = confirm.length > 0 && !matches;
  const canSubmit = acceptable && matches && !submitting;

  const submit = (): void => {
    if (!canSubmit) return;
    onSubmit(passphrase);
  };

  // Minimal local copy/download for the escrow (the RecoveryCodeDialog affordances
  // aren't exported). Both guard their platform API so a headless/SSR runtime is
  // a no-op rather than a throw.
  const copy = (): void => {
    if (recoveryKey === null) return;
    const clipboard = (navigator as { clipboard?: { writeText?: (t: string) => Promise<void> } })
      .clipboard;
    if (clipboard?.writeText === undefined) return;
    void clipboard.writeText(recoveryKey).then(
      () => {
        setCopied(true);
      },
      () => undefined,
    );
  };

  const download = (): void => {
    if (recoveryKey === null) return;
    const createUrl = (URL as { createObjectURL?: (b: Blob) => string }).createObjectURL;
    if (createUrl === undefined) return;
    const url = createUrl(new Blob([recoveryKey], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "astronote-recovery-key.txt";
    a.click();
    (URL as { revokeObjectURL?: (u: string) => void }).revokeObjectURL?.(url);
  };

  return (
    <Dialog
      open
      onClose={() => {
        if (!submitting && !succeeded) onDismiss();
      }}
      title="Create a recovery passphrase"
      dismissible={!submitting && !succeeded}
    >
      {succeeded ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-fg-muted">
            Your recovery passphrase is set. Remember it — you’ll need it to unlock your encrypted
            message history when you sign in on a new device. It’s never sent to the server, so
            nobody (not even us) can reset it for you.
          </p>
          {recoveryKey !== null && (
            <div className="flex flex-col gap-2">
              <button
                type="button"
                aria-expanded={revealKey}
                className="flex items-center gap-1 self-start text-xs text-fg-muted hover:text-fg"
                onClick={() => {
                  setRevealKey((v) => !v);
                }}
              >
                <ChevronRightIcon
                  className={`transition-transform ${revealKey ? "rotate-90" : ""}`}
                />
                Advanced: reveal recovery key
              </button>
              {revealKey && (
                <div className="flex flex-col gap-2">
                  <p className="text-xs text-fg-muted">
                    This one-time recovery key is a backup for your passphrase — an administrator
                    can use it to restore your access. Most people can skip this and just remember
                    their passphrase.
                  </p>
                  <code
                    data-testid="setup-recovery-key"
                    className="select-all break-all rounded border border-border bg-surface-muted px-3 py-2 text-center font-mono text-sm"
                  >
                    {recoveryKey}
                  </code>
                  <div className="flex gap-2">
                    <Button variant="secondary" size="sm" onClick={copy}>
                      {copied ? "Copied" : "Copy"}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={download}>
                      Download
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
          <Button onClick={onDone}>Done</Button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-fg-muted">
            Your recovery passphrase unlocks your encrypted message history on a new device. Choose
            something strong you’ll remember — it’s never sent to the server, so nobody (not even
            us) can reset it for you.
          </p>
          <PassphraseField
            value={passphrase}
            onChange={setPassphrase}
            label="Recovery passphrase"
            onValidityChange={setAcceptable}
            {...(userInputs ? { userInputs } : {})}
          />
          <div className="flex flex-col gap-1.5">
            <label htmlFor={confirmId} className="text-sm font-medium">
              Confirm recovery passphrase
            </label>
            <Input
              id={confirmId}
              type="password"
              autoComplete="new-password"
              value={confirm}
              invalid={showMismatch}
              onChange={(e) => {
                setConfirm(e.target.value);
              }}
              {...(showMismatch ? { "aria-describedby": mismatchId } : {})}
            />
            {showMismatch && (
              <p id={mismatchId} className="text-xs text-danger">
                Passphrases don’t match.
              </p>
            )}
          </div>
          {errorKind !== null && (
            <p role="alert" className="text-sm text-danger">
              {errorKind === "input"
                ? "That passphrase was rejected — choose a stronger one."
                : "Something went wrong setting up encryption. Please try again."}
            </p>
          )}
          <div className="flex gap-2">
            <Button
              onClick={submit}
              disabled={!canSubmit}
              loading={submitting}
              loadingLabel="Creating…"
            >
              {errorKind !== null ? "Try again" : "Create passphrase"}
            </Button>
            <Button variant="ghost" onClick={onDismiss} disabled={submitting}>
              Not now
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
