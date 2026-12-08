import { useState } from "react";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { SecretConfirmField } from "./SecretConfirmField";

/**
 * The destructive "reset encryption" confirmation surface. It is not currently
 * reachable from production UI: reset deletes key backups + 4S before UIA, so the
 * data layer refuses it for both password and SSO sessions. Kept isolated as a
 * presentational component for a future safe/pre-authenticated reset flow.
 */
export function ResetEncryptionDialog({
  onReset,
  resetting,
  errorKind,
  onCancel,
}: {
  onReset: (password: string) => void;
  resetting: boolean;
  errorKind: "password" | "transient" | null;
  onCancel: () => void;
}) {
  const [password, setPassword] = useState("");

  const submit = (): void => {
    if (password === "" || resetting) return;
    onReset(password);
  };

  return (
    <Dialog
      open
      onClose={() => {
        if (!resetting) onCancel();
      }}
      title="Reset encryption"
    >
      <div className="flex flex-col gap-3">
        <p className="text-sm text-fg-muted">
          Only do this if you’ve lost your recovery passphrase. Resetting creates a brand-new
          recovery passphrase and
          <strong className="text-fg">
            {" "}
            permanently loses access to your existing encrypted messages
          </strong>{" "}
          — they can’t be decrypted without the old passphrase. New messages will be encrypted with
          the new key.
        </p>
        <SecretConfirmField
          label="Password"
          caption="Confirm your password to continue"
          type="password"
          value={password}
          disabled={resetting}
          invalidMessage={errorKind === "password" ? "That password was incorrect." : null}
          transient={errorKind === "transient"}
          onChange={setPassword}
          onSubmit={submit}
        />
        <div className="flex gap-2">
          <Button variant="danger" onClick={submit} disabled={password === "" || resetting}>
            {resetting ? "Resetting…" : "Reset encryption"}
          </Button>
          <Button variant="ghost" onClick={onCancel} disabled={resetting}>
            Cancel
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
