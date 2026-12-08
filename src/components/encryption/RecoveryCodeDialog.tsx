import { useState } from "react";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";

/**
 * The one-time "Save your recovery code" surface (E2EE, M5). Blocking + not
 * dismissible: the user must copy/save the code and explicitly acknowledge before
 * continuing — this is the single Signal-style save-once moment, and gating it
 * (with sign-out disabled meanwhile, done by the caller) is what closes the
 * logout-during-bootstrap race. The code is shown ONCE and never persisted by us.
 */
export function RecoveryCodeDialog({
  recoveryKey,
  onAcknowledge,
}: {
  recoveryKey: string;
  onAcknowledge: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);

  const copy = (): void => {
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
    const createUrl = (URL as { createObjectURL?: (b: Blob) => string }).createObjectURL;
    if (createUrl === undefined) return;
    const url = createUrl(new Blob([recoveryKey], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "astronote-recovery-code.txt";
    a.click();
    (URL as { revokeObjectURL?: (u: string) => void }).revokeObjectURL?.(url);
  };

  return (
    <Dialog open onClose={() => undefined} title="Save your recovery code" dismissible={false}>
      <div className="flex flex-col gap-3">
        <p className="text-sm text-fg-muted">
          This code is the only way to read your encrypted message history on a new device. Save it
          somewhere safe — a password manager is ideal. It’s never sent to the server, so nobody
          (not even us) can recover it for you.
        </p>
        <code
          data-testid="recovery-code"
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
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={saved}
            onChange={(e) => {
              setSaved(e.target.checked);
            }}
          />
          I’ve saved my recovery code somewhere safe
        </label>
        <Button disabled={!saved} onClick={onAcknowledge}>
          Continue
        </Button>
      </div>
    </Dialog>
  );
}
