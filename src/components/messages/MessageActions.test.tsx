import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { MessageActions } from "./MessageActions";

// Stub the picker so "more reactions" is one deterministic button.
vi.mock("./ReactionPicker", () => ({
  ReactionPicker: ({ onSelect }: { onSelect: (e: string) => void }) => (
    <button
      onClick={() => {
        onSelect("🎉");
      }}
    >
      more-stub
    </button>
  ),
}));

function ev(overrides: Partial<EventDTO> = {}): EventDTO {
  return {
    id: "$e",
    roomId: "!r:agency.gov",
    senderId: "@alice:agency.gov",
    senderDisplayName: "Alice",
    ts: 1000,
    content: { kind: "text", plain: "hi" },
    reactions: [],
    status: "sent",
    ...overrides,
  };
}

function renderActions(
  props: {
    event: EventDTO;
    canEdit: boolean;
    canDelete: boolean;
    isOwn?: boolean;
    onEdit?: (e: EventDTO) => void;
    onConfirmingDeleteChange?: (active: boolean) => void;
  },
  layer: Partial<MatrixDataLayer>,
) {
  // Default to own-message semantics; admin tests pass isOwn: false explicitly.
  const merged = { isOwn: true, ...props };
  const qc = createQueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>
        <MessageActions {...merged} />
      </DataLayerProvider>
    </QueryClientProvider>,
  );
}

describe("MessageActions", () => {
  it("quick-react reacts with the chosen emoji", async () => {
    const addReaction = vi.fn().mockResolvedValue(undefined);
    renderActions(
      { event: ev(), canEdit: true, canDelete: true, onEdit: vi.fn() },
      { addReaction },
    );
    await userEvent.click(screen.getByRole("button", { name: "React with 👍" }));
    expect(addReaction).toHaveBeenCalledWith("!r:agency.gov", "$e", "👍");
  });

  it("quick-react on an emoji I've already reacted with REMOVES it (toggle, not a duplicate add)", async () => {
    const addReaction = vi.fn().mockResolvedValue(undefined);
    const removeReaction = vi.fn().mockResolvedValue(undefined);
    renderActions(
      {
        event: ev({
          reactions: [{ emoji: "👍", count: 1, userIds: ["@alice:agency.gov"], reactedByMe: true }],
        }),
        canEdit: true,
        canDelete: true,
      },
      { addReaction, removeReaction },
    );
    await userEvent.click(screen.getByRole("button", { name: "React with 👍" }));
    expect(removeReaction).toHaveBeenCalledWith("!r:agency.gov", "$e", "👍");
    expect(addReaction).not.toHaveBeenCalled();
  });

  it("more reactions forwards the picked emoji", async () => {
    const addReaction = vi.fn().mockResolvedValue(undefined);
    renderActions({ event: ev(), canEdit: false, canDelete: false }, { addReaction });
    await userEvent.click(screen.getByText("more-stub"));
    expect(addReaction).toHaveBeenCalledWith("!r:agency.gov", "$e", "🎉");
  });

  it("does not fire a second add for an emoji whose add is still pending", async () => {
    // addReaction never resolves → the add mutation stays pending.
    const addReaction = vi.fn().mockReturnValue(new Promise<void>(() => undefined));
    renderActions({ event: ev(), canEdit: false, canDelete: false }, { addReaction });
    const thumbs = screen.getByRole("button", { name: "React with 👍" });
    await userEvent.click(thumbs);
    expect(addReaction).toHaveBeenCalledTimes(1);
    // The matching quick button disables; a second click can't double-submit.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "React with 👍" })).toBeDisabled();
    });
    await userEvent.click(screen.getByRole("button", { name: "React with 👍" }));
    expect(addReaction).toHaveBeenCalledTimes(1);
    // A different quick emoji is still available.
    expect(screen.getByRole("button", { name: "React with ❤️" })).not.toBeDisabled();
  });

  it("the ⋯ menu's Edit item calls onEdit", async () => {
    const onEdit = vi.fn();
    renderActions({ event: ev(), canEdit: true, canDelete: true, onEdit }, {});
    await userEvent.click(screen.getByRole("button", { name: /more actions/i }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /edit/i }));
    expect(onEdit).toHaveBeenCalledWith(ev());
  });

  it("the ⋯ menu's Delete item inline-confirms, then redacts (guarding double submit)", async () => {
    const redactMessage = vi.fn().mockReturnValue(new Promise<void>(() => undefined));
    renderActions(
      { event: ev(), canEdit: true, canDelete: true, onEdit: vi.fn() },
      { redactMessage },
    );
    await userEvent.click(screen.getByRole("button", { name: /more actions/i }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /delete/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^delete$/i }));
    expect(redactMessage).toHaveBeenCalledWith("!r:agency.gov", "$e", null);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /deleting/i })).toBeDisabled();
    });
    await userEvent.click(screen.getByRole("button", { name: /deleting/i }));
    expect(redactMessage).toHaveBeenCalledTimes(1);
  });

  it("redacts another user's message via redactEvent (admin path) when not own", async () => {
    const redactEvent = vi.fn().mockResolvedValue(undefined);
    renderActions(
      {
        event: ev({ senderId: "@bob:agency.gov" }),
        canEdit: false,
        canDelete: true,
        isOwn: false,
      },
      { redactEvent },
    );
    await userEvent.click(screen.getByRole("button", { name: /more actions/i }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /delete/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^delete$/i }));
    expect(redactEvent).toHaveBeenCalledWith("!r:agency.gov", "$e", null);
  });

  it("the ⋯ menu's Copy text copies the message body to the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    // Another user's text message: no edit/delete, but Copy is still offered.
    renderActions(
      {
        event: ev({
          senderId: "@bob:agency.gov",
          content: { kind: "text", plain: "hello" },
        }),
        canEdit: false,
        canDelete: false,
      },
      {},
    );
    await userEvent.click(screen.getByRole("button", { name: /more actions/i }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /copy text/i }));
    expect(writeText).toHaveBeenCalledWith("hello");
  });

  it("reports delete-confirm open/close via onConfirmingDeleteChange", async () => {
    const onConfirmingDeleteChange = vi.fn();
    renderActions(
      { event: ev(), canEdit: true, canDelete: true, onEdit: vi.fn(), onConfirmingDeleteChange },
      {},
    );
    expect(onConfirmingDeleteChange).toHaveBeenLastCalledWith(false);
    await userEvent.click(screen.getByRole("button", { name: /more actions/i }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /delete/i }));
    expect(onConfirmingDeleteChange).toHaveBeenLastCalledWith(true);
    await userEvent.click(await screen.findByRole("button", { name: /^cancel$/i }));
    expect(onConfirmingDeleteChange).toHaveBeenLastCalledWith(false);
  });

  it("shows no ⋯ menu when the message is non-text and not editable/deletable", () => {
    renderActions(
      {
        event: ev({ content: { kind: "unknown", raw: "m.image" } }),
        canEdit: false,
        canDelete: false,
      },
      {},
    );
    expect(screen.queryByRole("button", { name: /more actions/i })).toBeNull();
  });
});
