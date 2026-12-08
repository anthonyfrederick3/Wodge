import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { SecretConfirmErrors, SecretConfirmField } from "./SecretConfirmField";

describe("SecretConfirmErrors", () => {
  it("shows the invalid message, the shared transient message, or nothing", () => {
    const { rerender } = render(
      <SecretConfirmErrors invalidMessage="Wrong code" transient={false} />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Wrong code");

    rerender(<SecretConfirmErrors invalidMessage={null} transient />);
    expect(screen.getByRole("alert")).toHaveTextContent(/couldn.t reach the server/i);

    rerender(<SecretConfirmErrors invalidMessage={null} transient={false} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("SecretConfirmField", () => {
  const base = {
    label: "Password",
    value: "",
    disabled: false,
    invalidMessage: null,
    transient: false,
    onChange: vi.fn(),
    onSubmit: vi.fn(),
  };

  it("submits on Enter and reports typed characters", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    render(<SecretConfirmField {...base} onChange={onChange} onSubmit={onSubmit} />);
    const input = screen.getByLabelText("Password");
    await user.type(input, "a");
    expect(onChange).toHaveBeenCalledWith("a");
    await user.type(input, "{Enter}");
    expect(onSubmit).toHaveBeenCalled();
  });

  it("marks the input invalid for either error kind and shows the copy", () => {
    const { rerender } = render(
      <SecretConfirmField {...base} invalidMessage="That password was incorrect." />,
    );
    expect(screen.getByLabelText("Password")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("That password was incorrect.");

    rerender(<SecretConfirmField {...base} transient />);
    expect(screen.getByLabelText("Password")).toHaveAttribute("aria-invalid", "true");
  });

  it("renders a caption line above the input when given", () => {
    render(<SecretConfirmField {...base} caption="Confirm your password to continue" />);
    expect(screen.getByText("Confirm your password to continue")).toBeInTheDocument();
  });
});
