import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { HighlightedText } from "./HighlightedText";

describe("HighlightedText", () => {
  it("wraps matched terms in <mark> and leaves the rest plain", () => {
    const { container } = render(<HighlightedText text="the deploy failed" terms={["deploy"]} />);
    const marks = container.querySelectorAll("mark");
    expect(marks).toHaveLength(1);
    expect(marks[0]?.textContent).toBe("deploy");
    // The full text is still present (segments concatenate back to the original).
    expect(container.textContent).toBe("the deploy failed");
  });

  it("renders no <mark> when nothing matches", () => {
    const { container } = render(<HighlightedText text="nothing here" terms={["absent"]} />);
    expect(container.querySelectorAll("mark")).toHaveLength(0);
    expect(container.textContent).toBe("nothing here");
  });

  it("does not interpret snippet content as HTML (XSS-safe)", () => {
    const { container } = render(
      <HighlightedText text="<img src=x onerror=alert(1)> deploy" terms={["deploy"]} />,
    );
    // The angle brackets are text, not an element.
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("<img src=x onerror=alert(1)> deploy");
    expect(container.querySelector("mark")?.textContent).toBe("deploy");
  });

  it("passes className through to the wrapper", () => {
    const { container } = render(
      <HighlightedText text="hi" terms={[]} className="line-clamp-2 text-sm" />,
    );
    expect(container.querySelector("span")).toHaveClass("line-clamp-2", "text-sm");
  });
});
