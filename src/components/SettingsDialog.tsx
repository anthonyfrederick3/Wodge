import { useEffect, useId, useRef, useState } from "react";
import { useSession } from "../hooks/auth/useSession";
import { useSetDisplayName, useSetProfileAvatar } from "../hooks/auth/useProfile";
import {
  useBootstrapEncryption,
  useChangeRecoveryPassphrase,
  useEncryptionState,
  useRestoreEncryption,
} from "../hooks/encryption/useEncryption";
import { PassphraseField } from "./encryption/PassphraseField";
import { DevicesSection } from "./encryption/DevicesDialog";
import { Button } from "./primitives/Button";
import { CheckIcon, ChevronRightIcon } from "./primitives/icons";
import { Dialog } from "./primitives/Dialog";
import { InlineError } from "./primitives/InlineError";
import { Input } from "./primitives/Input";
import { MediaAvatar } from "./primitives/MediaAvatar";
import { TabBar } from "./primitives/TabBar";
import { useTheme, type ThemeSetting } from "../hooks/useTheme";
import { usePrivacySettings } from "../hooks/usePrivacySettings";

/**
 * User settings — a single home for the account affordances that were otherwise
 * scattered across the `⋯` menu and one-off dialogs. Starts with the Encryption section:
 * unlike the account-menu item (which only appears AFTER an automatic bootstrap failed),
 * this always shows the account's E2EE state and a persistent, discoverable way to set it
 * up or recover it — the answer to "how do I enable encryption on an existing account".
 */
export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onClose={onClose} title="Settings">
      <div className="flex flex-col gap-6">
        <AppearanceSection />
        <ProfileSection />
        <DevicesSection enabled={open} collapsible />
        <EncryptionSection />
        <PrivacySection />
      </div>
    </Dialog>
  );
}

function AppearanceSection() {
  const { setting, setSetting } = useTheme();
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-sm font-semibold">Appearance</h3>
      <TabBar<ThemeSetting>
        tabs={[
          { id: "light", label: "Light" },
          { id: "dark", label: "Dark" },
          { id: "system", label: "System" },
        ]}
        active={setting}
        onSelect={setSetting}
      />
      <p className="text-xs text-fg-muted">System follows your OS setting.</p>
    </section>
  );
}

function ProfileSection() {
  const session = useSession();
  const setDisplayName = useSetDisplayName();
  const setAvatar = useSetProfileAvatar();
  const fileRef = useRef<HTMLInputElement>(null);
  const currentName = session.data?.displayName ?? "";
  const [name, setName] = useState(currentName);
  // Follow the session name when it changes elsewhere, but don't clobber an in-progress edit.
  useEffect(() => {
    setName(currentName);
  }, [currentName]);

  const dirty = name.trim() !== "" && name.trim() !== currentName;
  const save = (): void => {
    if (dirty && !setDisplayName.isPending) setDisplayName.mutate(name.trim());
  };
  const pickImage = (): void => {
    if (!setAvatar.isPending) fileRef.current?.click();
  };

  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-sm font-semibold">Profile</h3>
      <div className="flex items-center gap-3">
        <button
          type="button"
          aria-label="Change your profile image"
          disabled={setAvatar.isPending}
          onClick={pickImage}
          className="rounded-full ring-offset-2 ring-offset-surface transition hover:ring-2 hover:ring-border"
        >
          <MediaAvatar
            name={currentName || (session.data?.userId ?? "?")}
            mxc={session.data?.avatarMxc}
          />
        </button>
        <Button variant="secondary" size="sm" disabled={setAvatar.isPending} onClick={pickImage}>
          {setAvatar.isPending ? "Uploading…" : "Change image"}
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          aria-label="Profile image"
          className="sr-only"
          disabled={setAvatar.isPending}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) setAvatar.mutate(file);
            e.target.value = "";
          }}
        />
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs text-fg-muted">Display name</span>
        <div className="flex gap-2">
          <Input
            aria-label="Display name"
            value={name}
            invalid={setDisplayName.isError}
            disabled={setDisplayName.isPending}
            onChange={(e) => {
              setName(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") save();
            }}
          />
          <Button size="sm" onClick={save} disabled={!dirty || setDisplayName.isPending}>
            {setDisplayName.isPending ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
      {setAvatar.isError && <InlineError>Couldn’t update your image. Try again.</InlineError>}
      {setDisplayName.isError && (
        <InlineError>Couldn’t save your name. Check your connection and try again.</InlineError>
      )}
    </section>
  );
}

function EncryptionSection() {
  const state = useEncryptionState();
  const bootstrap = useBootstrapEncryption();
  const restore = useRestoreEncryption();
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [code, setCode] = useState("");

  const s = state.data;
  const setUp = s !== undefined && s.crossSigningReady && s.keyBackupEnabled;
  const needsRecovery = s?.needsRecovery === true;
  const needsSetup = s?.available === true && !needsRecovery && !setUp;

  const doSetUp = (): void => {
    // TODO Task 7/9: set/change recovery passphrase in Settings. bootstrapEncryption
    // now REQUIRES a user-chosen recovery passphrase (collected by the passphrase
    // setup dialog), so the legacy invisible no-arg "set up" call is disabled here.
    // Kept as a no-op so the section keeps compiling until the passphrase field lands.
  };
  const doRestore = (): void => {
    if (code.trim() === "" || restore.isPending) return;
    restore.mutate(code.trim(), {
      onSuccess: () => {
        setCode("");
      },
    });
  };

  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold">Account encryption</h3>
      {state.isPending && <p className="text-sm text-fg-muted">Checking encryption…</p>}
      {s && (
        <>
          {setUp && (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-fg-muted">
                <CheckIcon aria-hidden className="mr-1 inline align-[-0.125em]" />
                End-to-end encryption is on for this account, and your keys are backed up.
              </p>
              <ChangeRecoveryPassphrase />
            </div>
          )}
          {!s.available && (
            <p className="text-sm text-fg-muted">Encryption isn’t available on this session.</p>
          )}
          {needsRecovery && (
            <div className="flex flex-col gap-2">
              <p className="text-sm text-fg-muted">
                This device needs your recovery passphrase to read encrypted messages.
              </p>
              <div className="flex gap-2">
                <Input
                  aria-label="Recovery passphrase"
                  placeholder="Enter your recovery passphrase"
                  value={code}
                  invalid={restore.isError}
                  disabled={restore.isPending}
                  onChange={(e) => {
                    setCode(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") doRestore();
                  }}
                />
                <Button
                  size="sm"
                  onClick={doRestore}
                  disabled={restore.isPending || code.trim() === ""}
                >
                  {restore.isPending ? "Restoring…" : "Restore"}
                </Button>
              </div>
              {restore.isError && (
                <InlineError>
                  {restore.error.code === "InvalidInput"
                    ? "That recovery passphrase didn’t work. Check it and try again."
                    : "Couldn’t restore encryption. Check your connection and try again."}
                </InlineError>
              )}
            </div>
          )}
          {needsSetup && recoveryKey === null && (
            <div className="flex flex-col gap-2">
              <p className="text-sm text-fg-muted">
                Encryption isn’t set up yet. Set it up to protect your messages end-to-end and set a
                recovery passphrase to unlock them on a new device.
              </p>
              <Button
                size="sm"
                className="self-start"
                onClick={doSetUp}
                disabled={bootstrap.isPending}
              >
                {bootstrap.isPending ? "Setting up…" : "Set up encryption"}
              </Button>
              {bootstrap.isError && (
                <InlineError>Couldn’t set up encryption. Try again.</InlineError>
              )}
            </div>
          )}
          {recoveryKey !== null && (
            <div className="flex flex-col gap-2 rounded-md border border-border px-3 py-2">
              <p className="text-sm font-medium">Save your recovery key</p>
              <p className="text-xs text-fg-muted">
                Shown once. Store it somewhere safe — you’ll need it to unlock encrypted messages on
                a new device.
              </p>
              <code className="select-all break-all rounded bg-surface-muted px-2 py-1 text-sm">
                {recoveryKey}
              </code>
              <label className="flex items-center gap-2 text-xs text-fg-muted">
                <input
                  type="checkbox"
                  checked={savedConfirmed}
                  onChange={(e) => {
                    setSavedConfirmed(e.target.checked);
                  }}
                />
                I’ve saved my recovery key
              </label>
              <Button
                size="sm"
                className="self-start"
                disabled={!savedConfirmed}
                onClick={() => {
                  setRecoveryKey(null);
                }}
              >
                Done
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/**
 * Existing-user recovery-passphrase rotation (Task 9). Shown only once the
 * account is already set up — a legacy/needs-setup account with no Secret Storage
 * uses the fresh `bootstrapEncryption` setup path instead, never this.
 *
 * A collapsed "Change recovery passphrase" control opens a small form (a
 * strength-gated {@link PassphraseField} + a confirm field). Submitting calls the
 * ROTATION op `changeRecoveryPassphrase` — never fresh `bootstrapEncryption`,
 * whose setup resets key backup and would delete every backup version (Codex P0
 * #1). Because rotation REPLACES the default Secret Storage key, the form warns
 * up front that the previous recovery key stops working (Codex P1 #3 — never
 * claim the old key stays valid). On success it reveals the NEW base58 escrow —
 * demoted behind an "Advanced: recovery key" disclosure, since the everyday user
 * just remembers the passphrase.
 */
function ChangeRecoveryPassphrase() {
  const session = useSession();
  const change = useChangeRecoveryPassphrase();
  const confirmId = useId();
  const mismatchId = useId();
  const [open, setOpen] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [acceptable, setAcceptable] = useState(false);
  const [succeeded, setSucceeded] = useState(false);
  const [newEscrow, setNewEscrow] = useState<string | null>(null);
  const [revealKey, setRevealKey] = useState(false);

  // Penalize a passphrase that resembles the user's own id (same signal the
  // meter and every data-layer gate use).
  const userId = session.data?.userId;
  const userInputs = userId !== undefined ? [userId] : [];

  // An empty confirm isn't a "mismatch" (no red yet) — it just leaves submit
  // disabled; a non-empty, non-matching confirm is flagged.
  const matches = confirm.length > 0 && confirm === passphrase;
  const showMismatch = confirm.length > 0 && !matches;
  const canSubmit = acceptable && matches && !change.isPending;

  const reset = (): void => {
    setOpen(false);
    setSucceeded(false);
    setNewEscrow(null);
    setRevealKey(false);
    setPassphrase("");
    setConfirm("");
    setAcceptable(false);
    change.reset();
  };

  const submit = (): void => {
    if (!canSubmit) return;
    change.mutate(passphrase, {
      onSuccess: (result) => {
        setSucceeded(true);
        setNewEscrow(result.recoveryKey);
        setPassphrase("");
        setConfirm("");
      },
    });
  };

  if (succeeded) {
    return (
      <div className="flex flex-col gap-2 rounded-md border border-border px-3 py-2">
        <p className="text-sm font-medium">Your recovery passphrase was changed.</p>
        <p className="text-xs text-fg-muted">
          Remember your new recovery passphrase — you’ll need it to unlock encrypted messages on a
          new device. Your previous recovery key no longer works.
        </p>
        {newEscrow !== null && (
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
              Advanced: recovery key
            </button>
            {revealKey && (
              <div className="flex flex-col gap-2">
                <p className="text-xs text-fg-muted">
                  This one-time recovery key is a backup for your passphrase — an administrator can
                  use it to restore your access. Most people can skip this and just remember their
                  passphrase.
                </p>
                <code
                  data-testid="change-recovery-key"
                  className="select-all break-all rounded border border-border bg-surface-muted px-3 py-2 font-mono text-sm"
                >
                  {newEscrow}
                </code>
              </div>
            )}
          </div>
        )}
        <Button size="sm" className="self-start" onClick={reset}>
          Done
        </Button>
      </div>
    );
  }

  if (!open) {
    return (
      <Button
        variant="secondary"
        size="sm"
        className="self-start"
        onClick={() => {
          setOpen(true);
        }}
      >
        Change recovery passphrase
      </Button>
    );
  }

  return (
    <div className="flex flex-col gap-3 rounded-md border border-border px-3 py-2">
      <p className="text-sm text-danger">
        This replaces your current recovery — your previous recovery key will stop working.
      </p>
      <PassphraseField
        value={passphrase}
        onChange={setPassphrase}
        label="Recovery passphrase"
        userInputs={userInputs}
        onValidityChange={setAcceptable}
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
      {change.isError && (
        <InlineError>
          {change.error.code === "InvalidInput"
            ? "That passphrase was rejected — choose a stronger one."
            : "Couldn’t change your recovery passphrase. Check your connection and try again."}
        </InlineError>
      )}
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="danger"
          onClick={submit}
          disabled={!canSubmit}
          loading={change.isPending}
          loadingLabel="Changing…"
        >
          Change passphrase
        </Button>
        <Button size="sm" variant="ghost" onClick={reset} disabled={change.isPending}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/**
 * Privacy preferences (typing broadcast + read-receipt visibility). Same
 * section idiom as Appearance: a heading, control rows, muted help text.
 */
function PrivacySection() {
  const { broadcastTyping, privateReadReceipts, setBroadcastTyping, setPrivateReadReceipts } =
    usePrivacySettings();
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-sm font-semibold">Privacy</h3>
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-sm">Broadcast typing indicators</p>
          <p className="text-xs text-fg-muted">
            Others see when you’re typing. Off: you still see theirs.
          </p>
        </div>
        <Switch
          label="Broadcast typing indicators"
          checked={broadcastTyping}
          onChange={setBroadcastTyping}
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-sm">Send private read receipts</p>
          <p className="text-xs text-fg-muted">
            Read markers go as m.read.private — only you see exactly what you’ve read.
          </p>
        </div>
        <Switch
          label="Send private read receipts"
          checked={privateReadReceipts}
          onChange={setPrivateReadReceipts}
        />
      </div>
    </section>
  );
}

/**
 * A small on/off switch (dialog-local — not a shared primitive). Token-styled
 * track with a translating knob; transform-only motion per the doctrine.
 */
function Switch({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => {
        onChange(!checked);
      }}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors duration-fast ${
        checked ? "bg-primary" : "border border-border bg-surface-muted"
      }`}
    >
      <span
        aria-hidden="true"
        className={`absolute left-0.5 top-0.5 size-4 rounded-full bg-surface shadow-sm transition-transform duration-fast ${
          checked ? "translate-x-4" : "translate-x-0"
        }`}
      />
    </button>
  );
}
