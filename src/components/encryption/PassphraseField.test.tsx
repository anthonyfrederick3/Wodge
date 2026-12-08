import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { PassphraseField } from "./PassphraseField";

describe("PassphraseField", () => {
  const base = {
    value: "",
    onChange: vi.fn(),
  };

  it("reports typed characters to onChange", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<PassphraseField {...base} onChange={onChange} />);
    await user.type(screen.getByLabelText("Recovery passphrase"), "a");
    expect(onChange).toHaveBeenCalledWith("a");
  });

  it("renders under a custom label when one is given", () => {
    render(<PassphraseField {...base} label="New passphrase" />);
    expect(screen.getByLabelText("New passphrase")).toBeInTheDocument();
  });

  it("flags a weak passphrase and reports it as not acceptable", () => {
    const onValidityChange = vi.fn();
    render(<PassphraseField {...base} value="password123" onValidityChange={onValidityChange} />);

    const meter = screen.getByRole("meter");
    expect(meter).toHaveAttribute("aria-valuetext", expect.stringMatching(/weak/i));
    // A weak passphrase surfaces the top zxcvbn warning/suggestion.
    expect(screen.getByTestId("passphrase-feedback")).toBeInTheDocument();
    expect(onValidityChange).toHaveBeenCalledWith(false);
    expect(onValidityChange).not.toHaveBeenCalledWith(true);
  });

  it("accepts a strong passphrase, reports it acceptable, and hides the warning", () => {
    const onValidityChange = vi.fn();
    render(
      <PassphraseField
        {...base}
        value="correct horse battery staple vault 7"
        onValidityChange={onValidityChange}
      />,
    );

    const meter = screen.getByRole("meter");
    expect(meter).toHaveAttribute("aria-valuenow", "4");
    expect(screen.getByText("Strong")).toBeInTheDocument();
    expect(screen.queryByTestId("passphrase-feedback")).toBeNull();
    expect(onValidityChange).toHaveBeenCalledWith(true);
    expect(onValidityChange).not.toHaveBeenCalledWith(false);
  });

  it("penalizes a passphrase that echoes the user's own inputs", () => {
    const onValidityChange = vi.fn();
    render(
      <PassphraseField
        {...base}
        value="alice-in-wonderland"
        userInputs={["alice-in-wonderland"]}
        onValidityChange={onValidityChange}
      />,
    );
    expect(onValidityChange).toHaveBeenCalledWith(false);
  });

  it("toggles visibility so the passphrase can be revealed and hidden again", async () => {
    const user = userEvent.setup();
    render(<PassphraseField {...base} value="correct horse battery staple vault 7" />);

    const input = screen.getByLabelText("Recovery passphrase");
    expect(input).toHaveAttribute("type", "password");

    await user.click(screen.getByRole("button", { name: /show passphrase/i }));
    expect(input).toHaveAttribute("type", "text");

    await user.click(screen.getByRole("button", { name: /hide passphrase/i }));
    expect(input).toHaveAttribute("type", "password");
  });
});
