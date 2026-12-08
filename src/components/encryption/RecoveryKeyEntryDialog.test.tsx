import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { RecoveryKeyEntryDialog } from "./RecoveryKeyEntryDialog";

const BASE = {
  onRestore: vi.fn(),
  restoring: false,
  errorKind: null as "code" | "transient" | null,
  onDismiss: vi.fn(),
  onLostCode: vi.fn(),
  canReset: true,
};

describe("RecoveryKeyEntryDialog", () => {
  it("submits the entered recovery passphrase", async () => {
    const user = userEvent.setup();
    const onRestore = vi.fn();
    render(<RecoveryKeyEntryDialog {...BASE} onRestore={onRestore} />);

    const restore = screen.getByRole("button", { name: /^restore$/i });
    expect(restore).toBeDisabled();
    // The primary field is a masked passphrase field (no textbox role), so it's
    // reached by its label, not getByRole("textbox").
    await user.type(screen.getByLabelText(/recovery passphrase/i), "correct horse battery staple");
    expect(restore).toBeEnabled();
    await user.click(restore);
    expect(onRestore).toHaveBeenCalledWith("correct horse battery staple");
  });

  it("reveals the recovery-key field under Advanced and submits it", async () => {
    const user = userEvent.setup();
    const onRestore = vi.fn();
    render(<RecoveryKeyEntryDialog {...BASE} onRestore={onRestore} />);

    // Passphrase-first: the base58 key field is hidden until Advanced is opened.
    expect(screen.queryByLabelText(/recovery key/i)).toBeNull();

    await user.click(screen.getByRole("button", { name: /use a recovery key instead/i }));

    const keyField = screen.getByLabelText(/recovery key/i);
    await user.type(keyField, "EsTxMyRecoveryKey");
    await user.click(screen.getByRole("button", { name: /^restore$/i }));
    expect(onRestore).toHaveBeenCalledWith("EsTxMyRecoveryKey");
  });

  it("reveals the passphrase when the show toggle is pressed", async () => {
    const user = userEvent.setup();
    render(<RecoveryKeyEntryDialog {...BASE} />);

    const field = screen.getByLabelText(/recovery passphrase/i);
    expect(field).toHaveAttribute("type", "password");
    await user.click(screen.getByRole("button", { name: /show passphrase/i }));
    expect(field).toHaveAttribute("type", "text");
  });

  it("shows bad-secret copy for a code error", () => {
    render(<RecoveryKeyEntryDialog {...BASE} errorKind="code" />);
    expect(screen.getByRole("alert")).toHaveTextContent(/didn.t work/i);
  });

  it("shows retryable copy for a transient error (not 'wrong secret')", () => {
    render(<RecoveryKeyEntryDialog {...BASE} errorKind="transient" />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/couldn.t reach the server/i);
    expect(alert).not.toHaveTextContent(/didn.t work/i);
  });

  it("locks the surface while restoring (no dismiss, no resubmit)", async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(<RecoveryKeyEntryDialog {...BASE} restoring onDismiss={onDismiss} />);

    expect(screen.getByRole("button", { name: /restoring/i })).toBeDisabled();
    const notNow = screen.getByRole("button", { name: /not now/i });
    expect(notNow).toBeDisabled();
    await user.click(notNow);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("dismisses via 'Not now' when idle", async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(<RecoveryKeyEntryDialog {...BASE} onDismiss={onDismiss} />);
    await user.click(screen.getByRole("button", { name: /not now/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("routes the lost-passphrase reset affordance to the reset flow", async () => {
    const user = userEvent.setup();
    const onLostCode = vi.fn();
    render(<RecoveryKeyEntryDialog {...BASE} onLostCode={onLostCode} />);
    await user.click(screen.getByRole("button", { name: /lost your recovery passphrase/i }));
    expect(onLostCode).toHaveBeenCalledTimes(1);
  });

  it("hides the lost-passphrase reset path when reset isn't available", () => {
    render(<RecoveryKeyEntryDialog {...BASE} canReset={false} />);
    expect(screen.queryByRole("button", { name: /lost your recovery passphrase/i })).toBeNull();
  });
});
