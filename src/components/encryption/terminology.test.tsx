import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { renderWithProviders } from "../../test-utils/render";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { PassphraseSetupDialog } from "./PassphraseSetupDialog";
import { RecoveryKeyEntryDialog } from "./RecoveryKeyEntryDialog";
import { SettingsDialog } from "../SettingsDialog";

/**
 * Terminology guard for the passphrase-recovery migration (Task 10). The primary
 * user-facing term is "recovery passphrase" on every encryption surface; the old
 * "recovery code" label is retired, and the secret is NEVER called a "PIN". The
 * high-entropy base58 key survives only as an "Advanced: recovery key" escrow
 * affordance — its VALUE must stay behind an Advanced disclosure, never shown up
 * front.
 *
 * These assertions match visible labels/headings and the escrow value's testid —
 * not incidental identifiers — so the guard is about what the user reads, not the
 * component internals (props like `onLostCode` / `errorKind: "code"` are allowed).
 */

const RECOVERY_CODE = /recovery code/i;
const PIN = /\bpin\b/i;

/** The whole visible text of the single on-screen dialog. */
function dialogText(): string {
  return screen.getByRole("dialog").textContent;
}

/** No retired terminology ("recovery code", "PIN") anywhere the user can read it. */
function expectNoRetiredTerms(): void {
  const text = dialogText();
  expect(text).not.toMatch(RECOVERY_CODE);
  expect(text).not.toMatch(PIN);
}

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
  authType: "password",
};

const SETUP_BASE = {
  onSubmit: vi.fn(),
  submitting: false,
  errorKind: null as "input" | "transient" | null,
  succeeded: false,
  recoveryKey: null as string | null,
  onDone: vi.fn(),
  onDismiss: vi.fn(),
};

const ENTRY_BASE = {
  onRestore: vi.fn(),
  restoring: false,
  errorKind: null as "code" | "transient" | null,
  onDismiss: vi.fn(),
  onLostCode: vi.fn(),
  canReset: true,
};

describe("encryption terminology sweep", () => {
  it("PassphraseSetupDialog leads with the recovery passphrase, no retired terms", () => {
    render(<PassphraseSetupDialog {...SETUP_BASE} />);
    // The primary term is a visible field label.
    expect(screen.getByLabelText("Recovery passphrase")).toBeInTheDocument();
    expect(dialogText()).toMatch(/recovery passphrase/i);
    expectNoRetiredTerms();
  });

  it("PassphraseSetupDialog reveals the base58 recovery key only under Advanced", async () => {
    const user = userEvent.setup();
    render(<PassphraseSetupDialog {...SETUP_BASE} succeeded recoveryKey="EsGuardEscrowKey42" />);

    // The escrow value is collapsed until the Advanced disclosure is opened.
    expect(screen.queryByTestId("setup-recovery-key")).toBeNull();
    expect(dialogText()).not.toContain("EsGuardEscrowKey42");
    expectNoRetiredTerms();

    await user.click(screen.getByRole("button", { name: /advanced: reveal recovery key/i }));
    expect(screen.getByTestId("setup-recovery-key")).toHaveTextContent("EsGuardEscrowKey42");
    // Even with the escrow shown, "recovery key" is the only key term — never "code"/"PIN".
    expectNoRetiredTerms();
  });

  it("RecoveryKeyEntryDialog is passphrase-first with the recovery key behind Advanced", async () => {
    const user = userEvent.setup();
    render(<RecoveryKeyEntryDialog {...ENTRY_BASE} />);

    // The primary restore field is the recovery passphrase.
    expect(screen.getByLabelText("Recovery passphrase")).toBeInTheDocument();
    // The base58 recovery-key field is not present until Advanced is chosen.
    expect(screen.queryByLabelText("Recovery key")).toBeNull();
    expectNoRetiredTerms();

    await user.click(screen.getByRole("button", { name: /advanced: use a recovery key instead/i }));
    expect(screen.getByLabelText("Recovery key")).toBeInTheDocument();
    expectNoRetiredTerms();
  });

  it("Settings encryption section uses passphrase copy and hides the escrow value", async () => {
    const dataLayer = new InMemoryDataLayer({
      session: SESSION,
      encryption: {
        available: true,
        crossSigningReady: true,
        keyBackupEnabled: true,
        needsRecovery: false,
      },
    });
    renderWithProviders(<SettingsDialog open onClose={vi.fn()} />, { dataLayer });

    // Wait for the set-up state to resolve → the primary passphrase affordance.
    expect(
      await screen.findByRole("button", { name: /change recovery passphrase/i }),
    ).toBeInTheDocument();
    // The base58 escrow value is not shown outside the Advanced disclosure.
    expect(screen.queryByTestId("change-recovery-key")).toBeNull();
    expectNoRetiredTerms();
  });
});
