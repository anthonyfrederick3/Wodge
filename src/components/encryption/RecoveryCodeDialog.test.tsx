import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { RecoveryCodeDialog } from "./RecoveryCodeDialog";

const KEY = "EsTa BcDe FgHi JkLm NoPq RsTu VwXy Z234";

describe("RecoveryCodeDialog", () => {
  it("shows the code and blocks Continue until the user acknowledges saving it", async () => {
    const user = userEvent.setup();
    const onAcknowledge = vi.fn();
    render(<RecoveryCodeDialog recoveryKey={KEY} onAcknowledge={onAcknowledge} />);

    expect(screen.getByTestId("recovery-code")).toHaveTextContent(KEY);
    // Not dismissible — no ✕.
    expect(screen.queryByRole("button", { name: /^close$/i })).toBeNull();

    const cont = screen.getByRole("button", { name: /continue/i });
    expect(cont).toBeDisabled();
    await user.click(cont);
    expect(onAcknowledge).not.toHaveBeenCalled();

    await user.click(screen.getByRole("checkbox"));
    expect(cont).toBeEnabled();
    await user.click(cont);
    expect(onAcknowledge).toHaveBeenCalledTimes(1);
  });

  it("copies the code to the clipboard", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      render(<RecoveryCodeDialog recoveryKey={KEY} onAcknowledge={vi.fn()} />);
      await user.click(screen.getByRole("button", { name: /^copy$/i }));
      expect(writeText).toHaveBeenCalledWith(KEY);
      expect(await screen.findByRole("button", { name: /copied/i })).toBeInTheDocument();
    } finally {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });
});
