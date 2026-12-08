import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { setBroadcastTyping } from "../../hooks/usePrivacySettings";
import { Composer } from "./Composer";

function renderComposer(node: ReactNode, layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{node}</DataLayerProvider>
    </QueryClientProvider>,
  );
}

describe("Composer", () => {
  it("sends a message on Enter in normal mode", async () => {
    const sendMessage = vi.fn().mockResolvedValue({ id: "local:1" });
    renderComposer(<Composer roomId="!r:s" />, { sendMessage });
    await userEvent.type(screen.getByLabelText("Message"), "hello{Enter}");
    await waitFor(() => {
      expect(sendMessage).toHaveBeenCalledWith(
        "!r:s",
        { kind: "text", plain: "hello" },
        expect.any(String),
      );
    });
  });

  it("prefills the draft when entering edit mode", () => {
    renderComposer(
      <Composer roomId="!r:s" editing={{ eventId: "$e", initialText: "old text" }} />,
      {},
    );
    expect(screen.getByLabelText("Message")).toHaveValue("old text");
  });

  it("submits an edit via editMessage and exits edit mode on success", async () => {
    const editMessage = vi.fn().mockResolvedValue({ id: "$e" });
    const onCancelEdit = vi.fn();
    renderComposer(
      <Composer
        roomId="!r:s"
        editing={{ eventId: "$e", initialText: "old" }}
        onCancelEdit={onCancelEdit}
      />,
      { editMessage },
    );
    const input = screen.getByLabelText("Message");
    await userEvent.clear(input);
    await userEvent.type(input, "new text{Enter}");
    await waitFor(() => {
      expect(editMessage).toHaveBeenCalledWith("!r:s", "$e", {
        kind: "text",
        plain: "new text",
      });
    });
    await waitFor(() => {
      expect(onCancelEdit).toHaveBeenCalled();
    });
  });

  it("cancels edit mode on Escape", async () => {
    const onCancelEdit = vi.fn();
    renderComposer(
      <Composer
        roomId="!r:s"
        editing={{ eventId: "$e", initialText: "old" }}
        onCancelEdit={onCancelEdit}
      />,
      {},
    );
    await userEvent.type(screen.getByLabelText("Message"), "{Escape}");
    expect(onCancelEdit).toHaveBeenCalled();
  });

  it("cancels edit mode via the Cancel button", async () => {
    const onCancelEdit = vi.fn();
    renderComposer(
      <Composer
        roomId="!r:s"
        editing={{ eventId: "$e", initialText: "old" }}
        onCancelEdit={onCancelEdit}
      />,
      {},
    );
    await userEvent.click(screen.getByRole("button", { name: /cancel/i }));
    expect(onCancelEdit).toHaveBeenCalled();
  });
});

describe("Composer — outbound typing", () => {
  // The privacy store is module-level; restore the default (broadcast ON)
  // before each test so cases are order-independent.
  beforeEach(() => {
    setBroadcastTyping(true);
    window.localStorage.clear();
  });

  it("broadcasts on the first keystroke, then re-sends at most once per 4s", async () => {
    vi.useFakeTimers();
    try {
      const setTyping = vi.fn().mockResolvedValue(undefined);
      renderComposer(<Composer roomId="!r:s" />, { setTyping });
      const input = screen.getByLabelText("Message");

      fireEvent.change(input, { target: { value: "h" } });
      fireEvent.change(input, { target: { value: "he" } });
      fireEvent.change(input, { target: { value: "hel" } });
      await act(async () => {
        await Promise.resolve();
      });
      expect(setTyping).toHaveBeenCalledTimes(1);
      expect(setTyping).toHaveBeenLastCalledWith("!r:s", true);

      // Inside the 4s window: still one call. (The throttle is a Date.now() vs
      // ref comparison, not a timer.) Advance the fake clock and flush the
      // awaited microtask inside act, so React Query's async mutation-state
      // notification from the resolved setTyping settles within act, not after.
      await act(async () => {
        vi.advanceTimersByTime(3999);
        await Promise.resolve();
      });
      fireEvent.change(input, { target: { value: "hell" } });
      await act(async () => {
        await Promise.resolve();
      });
      expect(setTyping).toHaveBeenCalledTimes(1);

      // Past it: typing again re-sends.
      await act(async () => {
        vi.advanceTimersByTime(1);
        await Promise.resolve();
      });
      fireEvent.change(input, { target: { value: "hello" } });
      await act(async () => {
        await Promise.resolve();
      });
      expect(setTyping).toHaveBeenCalledTimes(2);
      expect(setTyping).toHaveBeenLastCalledWith("!r:s", true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends typing=false when the draft is cleared", async () => {
    const setTyping = vi.fn().mockResolvedValue(undefined);
    renderComposer(<Composer roomId="!r:s" />, { setTyping });
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hi" } });
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(setTyping).toHaveBeenCalledTimes(2);
    expect(setTyping).toHaveBeenLastCalledWith("!r:s", false);
  });

  it("sends typing=false on send", async () => {
    const setTyping = vi.fn().mockResolvedValue(undefined);
    const sendMessage = vi.fn().mockResolvedValue({ id: "local:1" });
    renderComposer(<Composer roomId="!r:s" />, { setTyping, sendMessage });
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hi" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(setTyping).toHaveBeenLastCalledWith("!r:s", false);
    await waitFor(() => {
      expect(sendMessage).toHaveBeenCalled();
    });
  });

  it("clears an outstanding notice on blur with an empty draft (setting flipped mid-draft)", async () => {
    const setTyping = vi.fn().mockResolvedValue(undefined);
    renderComposer(<Composer roomId="!r:s" />, { setTyping });
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hi" } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(setTyping).toHaveBeenCalledTimes(1);

    // Privacy off mid-draft: the change handler stops publishing, but the
    // outstanding true is still owed a false — blur with an empty draft pays it.
    act(() => {
      setBroadcastTyping(false);
    });
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(setTyping).toHaveBeenCalledTimes(1);
    fireEvent.blur(input);
    await act(async () => {
      await Promise.resolve();
    });
    expect(setTyping).toHaveBeenLastCalledWith("!r:s", false);
  });

  it("clears an outstanding notice on unmount", async () => {
    const setTyping = vi.fn().mockResolvedValue(undefined);
    const { unmount } = renderComposer(<Composer roomId="!r:s" />, { setTyping });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "hi" } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(setTyping).toHaveBeenCalledTimes(1);
    unmount();
    // The cleanup's best-effort mutate invokes the data layer on a microtask.
    await act(async () => {
      await Promise.resolve();
    });
    expect(setTyping).toHaveBeenLastCalledWith("!r:s", false);
  });

  it("never broadcasts when the privacy setting is off", async () => {
    act(() => {
      setBroadcastTyping(false);
    });
    const setTyping = vi.fn().mockResolvedValue(undefined);
    renderComposer(<Composer roomId="!r:s" />, { setTyping });
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hi" } });
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    await act(async () => {
      await Promise.resolve();
    });
    expect(setTyping).not.toHaveBeenCalled();
  });
});

describe("Composer — send morph", () => {
  beforeEach(() => {
    setBroadcastTyping(true);
    window.localStorage.clear();
  });

  it("swaps the send button to the sent state for ~1.4s after a successful send", async () => {
    vi.useFakeTimers();
    try {
      const sendMessage = vi.fn().mockResolvedValue({ id: "$1" });
      renderComposer(<Composer roomId="!r:s" />, { sendMessage, setTyping: vi.fn() });
      const button = screen.getByRole("button", { name: /^send$/i });
      expect(button).toHaveAttribute("data-state", "idle");

      const input = screen.getByLabelText("Message");
      fireEvent.change(input, { target: { value: "hi" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await act(async () => {
        await Promise.resolve();
      });
      expect(sendMessage).toHaveBeenCalled();
      // After success the visible label is the drawn check + "Sent".
      expect(screen.getByRole("button", { name: /^sent$/i })).toHaveAttribute("data-state", "sent");

      await act(async () => {
        vi.advanceTimersByTime(1399);
        await Promise.resolve();
      });
      expect(screen.getByRole("button", { name: /^sent$/i })).toBeInTheDocument();
      await act(async () => {
        vi.advanceTimersByTime(1);
        await Promise.resolve();
      });
      expect(screen.getByRole("button", { name: /^send$/i })).toHaveAttribute("data-state", "idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not show the sent state when the send fails", async () => {
    const sendMessage = vi.fn().mockRejectedValue(new Error("boom"));
    renderComposer(<Composer roomId="!r:s" />, { sendMessage, setTyping: vi.fn() });
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hi" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(screen.getByText(/send failed/i)).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /^send$/i })).toHaveAttribute("data-state", "idle");
  });
});
