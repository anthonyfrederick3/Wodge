import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { PassphraseSetupDialog } from "./PassphraseSetupDialog";

// A passphrase that clears the shared strength gate (zxcvbn score >= 4 + length
// floor) — the same one the plan uses across the suite.
const STRONG = "correct horse battery staple vault 7";

const BASE = {
  onSubmit: vi.fn(),
  submitting: false,
  errorKind: null as "input" | "transient" | null,
  succeeded: false,
  recoveryKey: null as string | null,
  onDone: vi.fn(),
  onDismiss: vi.fn(),
};

describe("PassphraseSetupDialog", () => {
  it("enables submit only for a strong, matching passphrase and bootstraps with it", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<PassphraseSetupDialog {...BASE} onSubmit={onSubmit} />);

    const submit = screen.getByRole("button", { name: /create passphrase/i });
    expect(submit).toBeDisabled();

    // A weak passphrase never enables submit.
    await user.type(screen.getByLabelText("Recovery passphrase"), "weak");
    expect(submit).toBeDisabled();

    // Strong, but no confirmation yet.
    await user.clear(screen.getByLabelText("Recovery passphrase"));
    await user.type(screen.getByLabelText("Recovery passphrase"), STRONG);
    expect(submit).toBeDisabled();

    // A mismatched confirmation is flagged and keeps submit disabled.
    await user.type(screen.getByLabelText("Confirm recovery passphrase"), "does-not-match");
    expect(submit).toBeDisabled();
    expect(screen.getByText(/don.t match/i)).toBeInTheDocument();

    // Matching confirmation enables submit → onSubmit gets the passphrase.
    await user.clear(screen.getByLabelText("Confirm recovery passphrase"));
    await user.type(screen.getByLabelText("Confirm recovery passphrase"), STRONG);
    await waitFor(() => {
      expect(submit).toBeEnabled();
    });
    await user.click(submit);
    expect(onSubmit).toHaveBeenCalledWith(STRONG);
  });

  it("never shows the escrow while collecting the passphrase", () => {
    render(<PassphraseSetupDialog {...BASE} />);
    expect(screen.queryByTestId("setup-recovery-key")).toBeNull();
    expect(screen.queryByRole("button", { name: /advanced: reveal recovery key/i })).toBeNull();
  });

  it("disables submit while the bootstrap is in flight", () => {
    render(<PassphraseSetupDialog {...BASE} submitting />);
    expect(screen.getByRole("button", { name: /create passphrase/i })).toBeDisabled();
  });

  it("reveals the escrow only under the Advanced disclosure after success", async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    render(
      <PassphraseSetupDialog {...BASE} succeeded recoveryKey="EsEscrowKey123" onDone={onDone} />,
    );

    // Success view: the passphrase fields are gone; the escrow is collapsed.
    expect(screen.queryByLabelText("Recovery passphrase")).toBeNull();
    expect(screen.queryByTestId("setup-recovery-key")).toBeNull();

    await user.click(screen.getByRole("button", { name: /advanced: reveal recovery key/i }));
    expect(screen.getByTestId("setup-recovery-key")).toHaveTextContent("EsEscrowKey123");
    expect(screen.getByRole("button", { name: /^copy$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^download$/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^done$/i }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("surfaces an inline retry on a transient failure", () => {
    render(<PassphraseSetupDialog {...BASE} errorKind="transient" />);
    expect(screen.getByRole("alert")).toHaveTextContent(/something went wrong/i);
    expect(screen.getByRole("button", { name: /try again/i })).toBeInTheDocument();
  });

  it("defers setup via Not now", async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(<PassphraseSetupDialog {...BASE} onDismiss={onDismiss} />);
    await user.click(screen.getByRole("button", { name: /not now/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
