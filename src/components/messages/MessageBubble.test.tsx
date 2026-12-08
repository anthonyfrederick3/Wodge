import { describe, it, expect, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { MessageBubble } from "./MessageBubble";

// Stub the hover toolbar; its behavior is covered in MessageActions.test. Here
// we only assert MessageBubble mounts it (with the right gating/props) and keeps
// rendering reaction pills itself.
vi.mock("./MessageActions", () => ({
  MessageActions: (props: {
    canEdit: boolean;
    canDelete: boolean;
    isOwn: boolean;
    onConfirmingDeleteChange?: (active: boolean) => void;
  }) => (
    <div
      data-testid="message-actions"
      data-can-edit={String(props.canEdit)}
      data-can-delete={String(props.canDelete)}
      data-is-own={String(props.isOwn)}
    >
      <button
        onClick={() => {
          props.onConfirmingDeleteChange?.(true);
        }}
      >
        mock-start-delete
      </button>
    </div>
  ),
}));

function event(overrides: Partial<EventDTO> = {}): EventDTO {
  return {
    id: "$e",
    roomId: "!r:agency.gov",
    senderId: "@bob:agency.gov",
    senderDisplayName: "Bob",
    ts: 1000,
    content: { kind: "text", plain: "hi" },
    reactions: [],
    status: "sent",
    ...overrides,
  };
}

function renderBubble(
  ev: EventDTO,
  layer: Partial<MatrixDataLayer>,
  onEdit?: (event: EventDTO) => void,
  canRedactOthers = false,
  continuation = false,
  extra: { animateEnter?: boolean; jumpTarget?: boolean } = {},
) {
  const qc = createQueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>
        <ul>
          <MessageBubble
            event={ev}
            ownUserId="@alice:agency.gov"
            canRedactOthers={canRedactOthers}
            continuation={continuation}
            {...(onEdit ? { onEdit } : {})}
            {...extra}
          />
        </ul>
      </DataLayerProvider>
    </QueryClientProvider>,
  );
}

/** The full provider tree as JSX — for rerender-based (prop-flip) tests. */
function bubbleTree(
  ev: EventDTO,
  qc: QueryClient,
  extra: { animateEnter?: boolean; jumpTarget?: boolean } = {},
) {
  return (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={{} as MatrixDataLayer}>
        <ul>
          <MessageBubble event={ev} ownUserId="@alice:agency.gov" {...extra} />
        </ul>
      </DataLayerProvider>
    </QueryClientProvider>
  );
}

/** jsdom has no CSS engine: dispatch animationend with a specific animationName. */
function animationEnd(el: Element, animationName: string) {
  const ev = new Event("animationend", { bubbles: true });
  Object.defineProperty(ev, "animationName", { value: animationName });
  fireEvent(el, ev);
}

describe("MessageBubble quick-react (dossier demo 10)", () => {
  it("double-click quick-reacts 👍 (the optimistic cache patch shows it instantly)", async () => {
    const addReaction = vi.fn().mockResolvedValue(undefined);
    renderBubble(event(), { addReaction });
    const content = screen.getByText("hi");
    expect(content.closest("div")?.className).toContain("[touch-action:manipulation]");
    fireEvent.doubleClick(content);
    await waitFor(() => {
      expect(addReaction).toHaveBeenCalledWith("!r:agency.gov", "$e", "👍");
    });
  });

  it("a pill created after the row's quiet window pops on arrival (optimistic add)", async () => {
    const qc = createQueryClient();
    const view = render(bubbleTree(event(), qc));
    // Past the 1s window that keeps row-arriving pills quiet (real clock).
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1100);
      });
    });
    // The optimistic patch adding my 👍 re-renders the row with a NEW pill.
    view.rerender(
      bubbleTree(
        event({
          reactions: [{ emoji: "👍", count: 1, reactedByMe: true, userIds: ["@alice:agency.gov"] }],
        }),
        qc,
      ),
    );
    const pill = await screen.findByRole("button", { name: /👍/ });
    expect(pill).toHaveClass("animate-pill-pop");
    expect(pill).toHaveAttribute("aria-pressed", "true");
  });

  it("double-click is forceOn: already-reacted rows don't re-send or un-react", () => {
    const addReaction = vi.fn().mockResolvedValue(undefined);
    const removeReaction = vi.fn().mockResolvedValue(undefined);
    renderBubble(
      event({
        reactions: [{ emoji: "👍", count: 1, reactedByMe: true, userIds: ["@alice:agency.gov"] }],
      }),
      { addReaction, removeReaction },
    );
    fireEvent.doubleClick(screen.getByText("hi"));
    expect(addReaction).not.toHaveBeenCalled();
    expect(removeReaction).not.toHaveBeenCalled();
  });

  it("no quick-react on a redacted message", () => {
    const addReaction = vi.fn().mockResolvedValue(undefined);
    renderBubble(event({ content: { kind: "redacted" } }), { addReaction });
    fireEvent.doubleClick(screen.getByText("Message deleted"));
    expect(addReaction).not.toHaveBeenCalled();
  });
});

describe("MessageBubble rendering", () => {
  it("is a memoised component (skips re-render when props are value-equal)", () => {
    // React.memo wraps the impl; the field comparator is what makes a new-but-
    // equal event object not re-render. The marker confirms the wrapper survives.
    expect((MessageBubble as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      Symbol.for("react.memo"),
    );
  });

  it("marks row content with content-visibility:auto without containing the overflowing toolbar", () => {
    renderBubble(event(), {});
    const row = screen.getByText("hi").closest("li");
    expect(row?.className).not.toContain("[content-visibility:auto]");
    const contained = row?.querySelector('[class*="[content-visibility:auto]"]');
    expect(contained?.className).toContain("[content-visibility:auto]");
    expect(contained?.className).toContain("[contain-intrinsic-size:auto_3rem]");
  });

  it("renders a membership change as a centered system notice, not a bubble", () => {
    renderBubble(
      event({
        senderId: "@bob:agency.gov",
        senderDisplayName: "Bob",
        content: {
          kind: "membership",
          change: "joined",
          userId: "@bob:agency.gov",
          displayName: "Bob",
        },
      }),
      {},
    );
    const notice = screen.getByRole("note");
    expect(notice.textContent).toBe("Bob joined the room");
    // No message-bubble avatar gutter for a system line.
    expect(notice.querySelector("img")).toBeNull();
  });

  it("names the actor for a kick", () => {
    renderBubble(
      event({
        senderId: "@dave:agency.gov",
        senderDisplayName: "Dave",
        content: {
          kind: "membership",
          change: "kicked",
          userId: "@carol:agency.gov",
          displayName: "Carol",
        },
      }),
      {},
    );
    expect(screen.getByRole("note").textContent).toBe("Carol was removed by Dave");
  });

  it("re-renders a membership row when the resolved display name changes (memo compares it)", () => {
    const base = event({
      content: {
        kind: "membership",
        change: "joined",
        userId: "@bob:agency.gov",
        displayName: "@bob:agency.gov",
      },
    });
    const { rerender } = renderBubble(base, {});
    expect(screen.getByRole("note").textContent).toBe("@bob:agency.gov joined the room");
    rerender(
      <QueryClientProvider client={createQueryClient()}>
        <DataLayerProvider dataLayer={{} as MatrixDataLayer}>
          <ul>
            <MessageBubble
              event={{
                ...base,
                content: { ...base.content, displayName: "Bob" } as EventDTO["content"],
              }}
              ownUserId="@alice:agency.gov"
            />
          </ul>
        </DataLayerProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("note").textContent).toBe("Bob joined the room");
  });
});

describe("MessageBubble reaction pills", () => {
  it("renders a pill with emoji and count, aria-pressed by reactedByMe", () => {
    renderBubble(
      event({
        reactions: [{ emoji: "👍", count: 2, userIds: ["@alice:agency.gov"], reactedByMe: true }],
      }),
      {},
    );
    const pill = screen.getByRole("button", { name: /👍/ });
    expect(pill).toHaveAttribute("aria-pressed", "true");
    expect(pill).toHaveTextContent("2");
  });

  it("clicking an un-reacted pill calls addReaction", async () => {
    const addReaction = vi.fn().mockResolvedValue(undefined);
    renderBubble(
      event({
        reactions: [{ emoji: "👍", count: 1, userIds: ["@bob:agency.gov"], reactedByMe: false }],
      }),
      { addReaction },
    );
    await userEvent.click(screen.getByRole("button", { name: /👍/ }));
    expect(addReaction).toHaveBeenCalledWith("!r:agency.gov", "$e", "👍");
  });

  it("does not dim a pill whose press is still in flight", async () => {
    // Spamming a reaction flashed grey: the in-flight guard shared the
    // capability guard's dimmed styling, so the control punished exactly the
    // rapid interaction it invites. It stays guarded — it just looks normal.
    let settle!: () => void;
    const addReaction = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    renderBubble(
      event({
        reactions: [{ emoji: "👍", count: 1, userIds: ["@bob:agency.gov"], reactedByMe: false }],
      }),
      { addReaction },
    );
    const pill = screen.getByRole("button", { name: /👍/ });
    await userEvent.click(pill);
    expect(pill.className).not.toContain("opacity-50");
    settle();
  });

  it("clicking a reacted pill calls removeReaction", async () => {
    const removeReaction = vi.fn().mockResolvedValue(undefined);
    renderBubble(
      event({
        reactions: [{ emoji: "👍", count: 1, userIds: ["@alice:agency.gov"], reactedByMe: true }],
      }),
      { removeReaction },
    );
    await userEvent.click(screen.getByRole("button", { name: /👍/ }));
    expect(removeReaction).toHaveBeenCalledWith("!r:agency.gov", "$e", "👍");
  });
});

describe("MessageBubble actions mounting + (edited)", () => {
  const own = (overrides: Partial<EventDTO> = {}) =>
    event({ senderId: "@alice:agency.gov", ...overrides });

  it("mounts the action toolbar on a sent message, with edit/delete for own messages", () => {
    renderBubble(own(), {}, vi.fn());
    const actions = screen.getByTestId("message-actions");
    expect(actions).toHaveAttribute("data-can-edit", "true");
    expect(actions).toHaveAttribute("data-can-delete", "true");
  });

  it("mounts the toolbar for another user's message but without edit/delete", () => {
    renderBubble(event({ senderId: "@bob:agency.gov" }), {}, vi.fn());
    const actions = screen.getByTestId("message-actions");
    expect(actions).toHaveAttribute("data-can-edit", "false");
    expect(actions).toHaveAttribute("data-can-delete", "false");
    expect(actions).toHaveAttribute("data-is-own", "false");
  });

  it("offers delete (not edit) on another user's message when the viewer can redact others", () => {
    renderBubble(event({ senderId: "@bob:agency.gov" }), {}, vi.fn(), true);
    const actions = screen.getByTestId("message-actions");
    expect(actions).toHaveAttribute("data-can-edit", "false");
    expect(actions).toHaveAttribute("data-can-delete", "true");
    // isOwn=false routes MessageActions to the admin redactEvent path.
    expect(actions).toHaveAttribute("data-is-own", "false");
  });

  it("reveals the toolbar on keyboard focus, not only hover (no invisible tabbable controls)", () => {
    // jsdom can't compute opacity, so guard the reveal classes directly: the
    // toolbar must un-hide on focus-within, else keyboard users tab into
    // invisible controls.
    renderBubble(own(), {}, vi.fn());
    const wrapper = screen.getByTestId("message-actions").parentElement;
    expect(wrapper).toHaveClass("group-hover:opacity-100");
    expect(wrapper).toHaveClass("group-focus-within:opacity-100");
  });

  // jsdom's PointerEvent ignores `pointerType` from the init dict, so build a
  // native event and define it explicitly.
  function pointerUp(el: Element, pointerType: string) {
    const ev = new Event("pointerup", { bubbles: true });
    Object.defineProperty(ev, "pointerType", { value: pointerType });
    fireEvent(el, ev);
  }

  it("reveals the toolbar on a touch tap of the message (no hover on touch)", () => {
    renderBubble(own(), {}, vi.fn());
    const wrapper = screen.getByTestId("message-actions").parentElement;
    expect(wrapper).toHaveClass("opacity-0");
    pointerUp(screen.getByText("hi"), "touch");
    expect(wrapper).toHaveClass("opacity-100");
    expect(wrapper).not.toHaveClass("opacity-0");
  });

  it("does not reveal the toolbar on a mouse tap (desktop uses hover)", () => {
    renderBubble(own(), {}, vi.fn());
    pointerUp(screen.getByText("hi"), "mouse");
    expect(screen.getByTestId("message-actions").parentElement).toHaveClass("opacity-0");
  });

  it("pins the toolbar visible while a delete confirmation is active", async () => {
    renderBubble(own(), {}, vi.fn());
    const wrapper = screen.getByTestId("message-actions").parentElement;
    expect(wrapper).toHaveClass("opacity-0");
    // MessageActions signals it entered delete-confirm.
    await userEvent.click(screen.getByText("mock-start-delete"));
    expect(wrapper).toHaveClass("opacity-100");
    expect(wrapper).not.toHaveClass("opacity-0");
  });

  it("does not mount the toolbar on a pending message", () => {
    renderBubble(own({ status: "pending", id: "local:t", txnId: "t" }), {}, vi.fn());
    expect(screen.queryByTestId("message-actions")).toBeNull();
  });

  it("does not mount the toolbar on an already-redacted message", () => {
    renderBubble(own({ content: { kind: "redacted" } }), {}, vi.fn());
    expect(screen.queryByTestId("message-actions")).toBeNull();
  });

  it("shows an (edited) indicator when the event was edited", () => {
    renderBubble(own({ edit: { editedAt: 1_700_000 } }), {});
    expect(screen.getByText(/\(edited\)/i)).toBeInTheDocument();
  });

  it("shows no (edited) indicator on an unedited message", () => {
    renderBubble(own(), {});
    expect(screen.queryByText(/\(edited\)/i)).toBeNull();
  });

  it("renders a placeholder for an undecryptable encrypted message", () => {
    renderBubble(own({ content: { kind: "encrypted" } }), {});
    expect(screen.getByText(/can.t be shown \(no keys\)/i)).toBeInTheDocument();
  });

  it("renders the sender's avatar image (blob-fetched) when senderAvatarMxc is present", async () => {
    URL.createObjectURL = vi.fn(() => "blob:alice");
    URL.revokeObjectURL = vi.fn();
    const resolveMedia = vi.fn().mockResolvedValue(new Blob(["x"]));
    const { container } = renderBubble(own({ senderAvatarMxc: "mxc://hs/alice" }), {
      resolveMedia,
    });
    // Authed media is fetched as a blob, not a plain <img src=https-url>.
    // Use testing-library's waitFor (wraps the async setUrl in act()).
    await waitFor(() => {
      expect(container.querySelector('img[src="blob:alice"]')).not.toBeNull();
    });
    expect(resolveMedia).toHaveBeenCalledWith("mxc://hs/alice");
  });

  it("exposes the exact send time on the bubble for hover (any message)", () => {
    renderBubble(own({ ts: 1_700_000_000_000 }), {});
    const bubble = screen.getByText("hi").closest("div[title]");
    expect(bubble).not.toBeNull();
    // The full date+time (not just the minute label) is available on hover.
    expect(bubble).toHaveAttribute("title", new Date(1_700_000_000_000).toLocaleString());
  });

  it("hides the sender header on a continuation message (time on hover only)", () => {
    const { container } = renderBubble(
      event({ senderId: "@bob:agency.gov", senderDisplayName: "Bob" }),
      {},
      undefined,
      false,
      true,
    );
    // No always-visible sender name for a grouped continuation.
    expect(screen.queryByText("Bob")).toBeNull();
    // Its time lives in the gutter, hidden until hover (no always-visible time).
    expect(container.querySelector("time")).toHaveClass("hidden");
    // The exact send time is still reachable via the row's hover title.
    expect(container.querySelector("[title]")).not.toBeNull();
  });

  it("reveals a continuation message's time on a touch tap (mobile has no hover)", () => {
    const { container } = renderBubble(
      event({ senderId: "@bob:agency.gov", senderDisplayName: "Bob" }),
      {},
      undefined,
      false,
      true,
    );
    const time = container.querySelector("time");
    expect(time).toHaveClass("hidden");
    // A touch tap on the message reveals the gutter time (no hover on touch).
    pointerUp(screen.getByText("hi"), "touch");
    expect(time).not.toHaveClass("hidden");
    expect(time).toHaveClass("block");
  });

  it("still marks a continuation message as (edited)", () => {
    renderBubble(
      event({ senderId: "@bob:agency.gov", edit: { editedAt: 1_700_000 } }),
      {},
      undefined,
      false,
      true,
    );
    expect(screen.getByText(/\(edited\)/i)).toBeInTheDocument();
  });
});

describe("MessageBubble outbound status", () => {
  const own = (overrides: Partial<EventDTO> = {}) =>
    event({ senderId: "@alice:agency.gov", ...overrides });

  it("shows 'Sending…' only after a pending message lingers (no flash on fast sends)", () => {
    vi.useFakeTimers();
    try {
      renderBubble(own({ status: "pending", id: "local:t", txnId: "t" }), {});
      // Not shown immediately, nor just before the delay elapses.
      expect(screen.queryByText("Sending…")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(1999);
      });
      expect(screen.queryByText("Sending…")).toBeNull();
      // Surfaces once it's been pending long enough.
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.getByText("Sending…")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders Not delivered + Retry + Cancel on a failed message with a txnId", () => {
    renderBubble(
      own({ status: "failed", id: "local:t1", txnId: "t1", failure: { reason: "M_FORBIDDEN" } }),
      {},
    );
    expect(screen.getByText("Not delivered")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("Retry calls resendMessage with the room id and txn id", async () => {
    const resendMessage = vi.fn().mockResolvedValue(undefined);
    renderBubble(own({ status: "failed", id: "local:t1", txnId: "t1" }), { resendMessage });
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(resendMessage).toHaveBeenCalledWith("!r:agency.gov", "t1");
  });

  it("Cancel calls cancelMessage with the room id and txn id", async () => {
    const cancelMessage = vi.fn().mockResolvedValue(undefined);
    renderBubble(own({ status: "failed", id: "local:t1", txnId: "t1" }), { cancelMessage });
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cancelMessage).toHaveBeenCalledWith("!r:agency.gov", "t1");
  });

  it("renders no failed actions when the failed echo has no txnId (defensive)", () => {
    renderBubble(own({ status: "failed", id: "local:t1" }), {});
    expect(screen.queryByText("Not delivered")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});

describe("MessageBubble row motion (dossier demo 07)", () => {
  const own = (overrides: Partial<EventDTO> = {}) =>
    event({ senderId: "@alice:agency.gov", ...overrides });

  it("fades the row hover wash in over 120ms (transition, not a snap)", () => {
    renderBubble(event(), {});
    const row = screen.getByText("hi").closest("li");
    expect(row).toHaveClass("transition-[background-color]");
    expect(row).toHaveClass("duration-fast");
    expect(row).toHaveClass("hover:bg-surface-muted/40");
  });

  it("applies the msg-in enter pop on the row's FIRST render when animateEnter is set", () => {
    renderBubble(event(), {}, undefined, false, false, { animateEnter: true });
    expect(screen.getByText("hi").closest("li")).toHaveClass("animate-msg-in");
  });

  it("renders no enter pop by default", () => {
    renderBubble(event(), {});
    expect(screen.getByText("hi").closest("li")).not.toHaveClass("animate-msg-in");
  });

  it("keeps the pop when animateEnter flips back to false (captured on mount — the class is never toggled off mid-flight)", () => {
    const qc = createQueryClient();
    const view = render(bubbleTree(event(), qc, { animateEnter: true }));
    const row = screen.getByText("hi").closest("li");
    expect(row).toHaveClass("animate-msg-in");
    view.rerender(bubbleTree(event(), qc, { animateEnter: false }));
    expect(row).toHaveClass("animate-msg-in");
  });

  it("lifts the hover toolbar 2px as it reveals (translate + opacity, duration-fast)", () => {
    renderBubble(own(), {}, vi.fn());
    const wrapper = screen.getByTestId("message-actions").parentElement;
    expect(wrapper).toHaveClass("transition-[opacity,transform]");
    expect(wrapper).toHaveClass("duration-fast");
    // Hidden: 2px below; revealed (hover/focus/tap): translate-y-0.
    expect(wrapper).toHaveClass("translate-y-0.5");
    expect(wrapper).toHaveClass("group-hover:translate-y-0");
    expect(wrapper).toHaveClass("group-focus-within:translate-y-0");
  });

  it("uses the same toolbar lift on the touch-tap reveal path", () => {
    renderBubble(own(), {}, vi.fn());
    const wrapper = screen.getByTestId("message-actions").parentElement;
    expect(wrapper).toHaveClass("translate-y-0.5");
    const ev = new Event("pointerup", { bubbles: true });
    Object.defineProperty(ev, "pointerType", { value: "touch" });
    fireEvent(screen.getByText("hi"), ev);
    expect(wrapper).toHaveClass("translate-y-0");
    expect(wrapper).not.toHaveClass("translate-y-0.5");
  });
});

describe("MessageBubble failed-send motion + fail line (dossier demo 07)", () => {
  const own = (overrides: Partial<EventDTO> = {}) =>
    event({ senderId: "@alice:agency.gov", ...overrides });

  it("gives a failed row the persistent danger wash", () => {
    renderBubble(own({ status: "failed", id: "local:t1", txnId: "t1" }), {});
    expect(screen.getByText("hi").closest("li")).toHaveClass("bg-danger-bg");
  });

  it("does NOT shake a row that mounts already failed (shake is for the transition)", () => {
    renderBubble(own({ status: "failed", id: "local:t1", txnId: "t1" }), {});
    const row = screen.getByText("hi").closest("li");
    expect(row).toHaveClass("bg-danger-bg");
    expect(row).not.toHaveClass("animate-shake");
  });

  it("shakes once when status flips pending → failed, and the class comes off on animationend", () => {
    const qc = createQueryClient();
    const pending = own({ status: "pending", id: "local:t1", txnId: "t1" });
    const view = render(bubbleTree(pending, qc));
    const row = screen.getByText("hi").closest("li");
    expect(row).not.toHaveClass("animate-shake");

    view.rerender(
      bubbleTree({ ...pending, status: "failed", failure: { reason: "M_FORBIDDEN" } }, qc),
    );
    expect(row).toHaveClass("animate-shake");
    expect(row).toHaveClass("bg-danger-bg");

    // One-shot: the class is removed when the animation ends so a later
    // re-fail of the same row can fire it again.
    animationEnd(row!, "shake");
    expect(row).not.toHaveClass("animate-shake");
  });

  it("renders the dossier fail line: danger badge + Not delivered (reason on title)", () => {
    renderBubble(
      own({ status: "failed", id: "local:t1", txnId: "t1", failure: { reason: "M_FORBIDDEN" } }),
      {},
    );
    const line = screen.getByRole("alert");
    const badge = line.querySelector('[aria-hidden="true"]');
    expect(badge).toHaveTextContent("!");
    expect(badge?.className).toContain("bg-danger");
    expect(badge?.className).toContain("rounded-full");
    expect(badge?.className).toContain("size-[15px]");
    expect(screen.getByText("Not delivered")).toHaveAttribute("title", "M_FORBIDDEN");
  });

  it("swaps Retry/Cancel for a spinner while the retry is in flight", async () => {
    // Never settles → the resend mutation stays pending.
    const resendMessage = vi.fn().mockReturnValue(
      new Promise<void>(() => {
        /* never settles — keeps the mutation pending */
      }),
    );
    renderBubble(own({ status: "failed", id: "local:t1", txnId: "t1" }), { resendMessage });
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.getByRole("status", { name: "Retrying" })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });
});

describe("MessageBubble reaction pill pop (dossier demo 10)", () => {
  const reacted = (count: number, reactedByMe: boolean): EventDTO =>
    event({
      reactions: [
        {
          emoji: "👍",
          count,
          userIds: reactedByMe ? ["@alice:agency.gov"] : ["@bob:agency.gov"],
          reactedByMe,
        },
      ],
    });

  it("bumps the count when it changes (and the bump class comes off on animationend)", () => {
    const qc = createQueryClient();
    const view = render(bubbleTree(reacted(1, false), qc));
    const pill = screen.getByRole("button", { name: /👍/ });
    // Mounted with the timeline: no pop, no bump.
    expect(pill).not.toHaveClass("animate-pill-pop");
    expect(pill.querySelector(".tabular-nums")).not.toHaveClass("animate-count-bump");

    view.rerender(bubbleTree(reacted(2, false), qc));
    const count = pill.querySelector(".tabular-nums");
    expect(count).toHaveClass("animate-count-bump");
    expect(count).toHaveTextContent("2");
    // A count change alone does not pop the pill.
    expect(pill).not.toHaveClass("animate-pill-pop");

    animationEnd(count!, "count-bump");
    expect(count).not.toHaveClass("animate-count-bump");
  });

  it("pops the pill when reactedByMe flips (toggle), re-fireable after animationend", () => {
    const qc = createQueryClient();
    const view = render(bubbleTree(reacted(1, false), qc));
    const pill = screen.getByRole("button", { name: /👍/ });

    view.rerender(bubbleTree(reacted(2, true), qc));
    expect(pill).toHaveClass("animate-pill-pop");
    // The count changed too, so the count bumps in place.
    expect(pill.querySelector(".tabular-nums")).toHaveClass("animate-count-bump");

    animationEnd(pill, "pill-pop");
    expect(pill).not.toHaveClass("animate-pill-pop");
    // Re-fires on the next toggle.
    view.rerender(bubbleTree(reacted(1, false), qc));
    expect(pill).toHaveClass("animate-pill-pop");
  });

  it("gives the pill a fast press scale and the count tabular-nums", () => {
    renderBubble(reacted(3, false), {});
    const pill = screen.getByRole("button", { name: /👍/ });
    expect(pill).toHaveClass("active:scale-[0.97]");
    expect(pill).toHaveClass("transition-transform");
    const count = pill.querySelector(".tabular-nums");
    expect(count).toHaveClass("inline-block");
    expect(count).toHaveClass("min-w-[1ch]");
  });
});

describe("MessageBubble jump-target flash (roadmap 2b)", () => {
  it("marks the jump target with a left accent bar and a releasing bg flash", async () => {
    renderBubble(event(), {}, undefined, false, false, { jumpTarget: true });
    const row = screen.getByText("hi").closest("li");
    const bar = row?.querySelector('span[aria-hidden="true"]');
    expect(bar?.className).toContain("bg-primary");
    expect(bar?.className).toContain("w-0.5");
    // The flash starts colored and fades via the 2s background transition…
    expect(row).toHaveClass("bg-primary/15");
    expect(row).toHaveClass("duration-[2000ms]");
    // …releasing on the next frame(s). The bar persists.
    await waitFor(() => {
      expect(row).not.toHaveClass("bg-primary/15");
    });
    expect(row?.querySelector('span[aria-hidden="true"]')).not.toBeNull();
  });

  it("renders no jump chrome on an ordinary row", () => {
    renderBubble(event(), {});
    const row = screen.getByText("hi").closest("li");
    expect(row?.querySelector('span[aria-hidden="true"]')).toBeNull();
    expect(row).not.toHaveClass("bg-primary/15");
  });
});

describe("MessageBubble authenticity shields (E2EE)", () => {
  it("renders a red shield with its reason copy", () => {
    renderBubble(event({ shield: { colour: "red", code: "unsigned_device" } }), {});
    const shield = screen.getByRole("img", { name: /authenticity warning/i });
    expect(shield).toHaveAccessibleName(/device its owner hasn’t verified/i);
    expect(shield.className).toContain("text-danger");
  });

  it("renders a grey shield for a caveat, and none for a clean message", () => {
    const { rerender, container } = renderBubble(
      event({ shield: { colour: "grey", code: "authenticity_not_guaranteed" } }),
      {},
    );
    const shield = screen.getByRole("img", { name: /authenticity warning/i });
    expect(shield).toHaveAccessibleName(/can’t be guaranteed/i);
    expect(shield.className).not.toContain("text-danger");
    void rerender;
    void container;
  });

  it("shows no shield on an ordinary message", () => {
    renderBubble(event(), {});
    expect(screen.queryByRole("img", { name: /authenticity warning/i })).toBeNull();
  });

  it("keeps the shield visible on grouped continuations (no header row)", () => {
    renderBubble(event({ shield: { colour: "red", code: "unknown" } }), {}, undefined, false, true);
    expect(screen.getByRole("img", { name: /authenticity warning/i })).toBeInTheDocument();
  });

  it("re-renders when only the shield changed (memo comparator covers it)", () => {
    const base = event();
    const qc = createQueryClient();
    const view = render(
      <QueryClientProvider client={qc}>
        <DataLayerProvider dataLayer={{} as MatrixDataLayer}>
          <ul>
            <MessageBubble
              event={base}
              ownUserId="@alice:agency.gov"
              canRedactOthers={false}
              continuation={false}
            />
          </ul>
        </DataLayerProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("img", { name: /authenticity warning/i })).toBeNull();
    // Same values, new object — plus a shield: the memo must let this through.
    view.rerender(
      <QueryClientProvider client={qc}>
        <DataLayerProvider dataLayer={{} as MatrixDataLayer}>
          <ul>
            <MessageBubble
              event={{ ...base, shield: { colour: "red", code: "unknown" } }}
              ownUserId="@alice:agency.gov"
              canRedactOthers={false}
              continuation={false}
            />
          </ul>
        </DataLayerProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("img", { name: /authenticity warning/i })).toBeInTheDocument();
  });
});
