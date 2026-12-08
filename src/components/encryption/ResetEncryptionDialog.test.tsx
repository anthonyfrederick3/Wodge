import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ResetEncryptionDialog } from "./ResetEncryptionDialog";

const BASE = {
  onReset: vi.fn(),
  resetting: false,
  errorKind: null as "password" | "transient" | null,
  onCancel: vi.fn(),
};

describe("ResetEncryptionDialog", () => {
  it("spells out that reset is destructive and needs the password", () => {
    render(<ResetEncryptionDialog {...BASE} />);
    expect(screen.getByRole("dialog", { name: /reset encryption/i })).toHaveTextContent(
      /permanently loses access to your existing encrypted messages/i,
    );
    expect(screen.getByLabelText(/password/i)).toBeInTheDocument();
  });

  it("submits the reset with the entered password", async () => {
    const user = userEvent.setup();
    const onReset = vi.fn();
    render(<ResetEncryptionDialog {...BASE} onReset={onReset} />);

    const reset = screen.getByRole("button", { name: /^reset encryption$/i });
    expect(reset).toBeDisabled();
    await user.type(screen.getByLabelText(/password/i), "hunter2");
    expect(reset).toBeEnabled();
    await user.click(reset);
    expect(onReset).toHaveBeenCalledWith("hunter2");
  });

  it("shows bad-password copy vs transient copy", () => {
    const { rerender } = render(<ResetEncryptionDialog {...BASE} errorKind="password" />);
    expect(screen.getByRole("alert")).toHaveTextContent(/password was incorrect/i);
    rerender(<ResetEncryptionDialog {...BASE} errorKind="transient" />);
    expect(screen.getByRole("alert")).toHaveTextContent(/couldn.t reach the server/i);
  });

  it("locks the surface while resetting (no cancel, no resubmit)", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    render(<ResetEncryptionDialog {...BASE} resetting onCancel={onCancel} />);
    expect(screen.getByRole("button", { name: /resetting/i })).toBeDisabled();
    const cancel = screen.getByRole("button", { name: /cancel/i });
    expect(cancel).toBeDisabled();
    await user.click(cancel);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("cancels when idle", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    render(<ResetEncryptionDialog {...BASE} onCancel={onCancel} />);
    await user.click(screen.getByRole("button", { name: /cancel/i }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
