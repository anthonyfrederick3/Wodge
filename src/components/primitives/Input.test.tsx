import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { Input } from "./Input";

describe("Input", () => {
  it("renders as a text input by default", () => {
    render(<Input aria-label="name" />);
    expect(screen.getByLabelText("name")).toHaveAttribute("type", "text");
  });

  it("honors explicit type", () => {
    render(<Input type="password" aria-label="pw" />);
    expect(screen.getByLabelText("pw")).toHaveAttribute("type", "password");
  });

  it("accepts typed input via the keyboard", async () => {
    const user = userEvent.setup();
    render(<Input aria-label="name" />);
    await user.type(screen.getByLabelText("name"), "alice");
    expect(screen.getByLabelText("name")).toHaveValue("alice");
  });

  it("sets aria-invalid='true' when invalid is true", () => {
    render(<Input invalid aria-label="x" />);
    expect(screen.getByLabelText("x")).toHaveAttribute("aria-invalid", "true");
  });

  it("omits aria-invalid when invalid is not set", () => {
    render(<Input aria-label="x" />);
    expect(screen.getByLabelText("x")).not.toHaveAttribute("aria-invalid");
  });

  it("supports caller-provided className alongside the default classes", () => {
    render(<Input aria-label="x" className="my-extra" />);
    expect(screen.getByLabelText("x").className).toContain("my-extra");
    expect(screen.getByLabelText("x").className).toContain("rounded-md");
  });
});
