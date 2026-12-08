import type { RoomDTO, RoomInviteDTO } from "@chat/contracts/dtos/rooms";
import { DataLayerError } from "../../data/errors";
import { useInvites } from "../../hooks/rooms/useInvites";
import { useDeclineInvite, useJoinRoom } from "../../hooks/rooms/useMembership";
import { Button } from "../primitives/Button";
import { MediaAvatar } from "../primitives/MediaAvatar";
import { InlineError } from "../primitives/InlineError";

/**
 * Pending room invites surfaced at the top of the rail. Renders nothing until
 * there's at least one invite, so it stays invisible in the common case. Each
 * row offers Accept (joinRoom → navigate via `onAccepted`) and Decline
 * (leaveRoom); both emit room.updated / room.removed, so the central router
 * refreshes this list and the accepted/declined invite drops out on its own.
 */
export function InvitesList({
  onAccepted,
}: {
  onAccepted?: (room: RoomDTO, isSpace: boolean) => void;
} = {}) {
  const invites = useInvites();
  const items = invites.data ?? [];
  // Stay silent while loading/erroring and when there's nothing pending — invites
  // are a secondary affordance and shouldn't add chrome to an empty rail.
  if (items.length === 0) return null;

  return (
    <section
      aria-labelledby="invites-heading"
      className="flex flex-col gap-2 rounded-lg border border-border bg-surface-muted/40 p-2"
    >
      <h2
        id="invites-heading"
        className="px-1 text-xs font-semibold uppercase tracking-wide text-fg-muted"
      >
        Invites
      </h2>
      <ul className="flex flex-col gap-1">
        {items.map((invite) => (
          <InviteRow key={invite.roomId} invite={invite} onAccepted={onAccepted} />
        ))}
      </ul>
    </section>
  );
}

function InviteRow({
  invite,
  onAccepted,
}: {
  invite: RoomInviteDTO;
  onAccepted: ((room: RoomDTO, isSpace: boolean) => void) | undefined;
}) {
  const accept = useJoinRoom();
  const decline = useDeclineInvite();
  const busy = accept.isPending || decline.isPending;
  const inviter = invite.inviterName ?? invite.inviterId;

  return (
    <li className="flex flex-col gap-2 rounded-md px-1 py-1.5">
      <div className="flex items-center gap-3">
        <MediaAvatar name={invite.name} mxc={invite.avatarMxc} />
        <div className="flex min-w-0 flex-1 flex-col text-left">
          <span className="truncate text-sm font-medium">{invite.name}</span>
          <span className="truncate text-xs text-fg-muted">
            {invite.isSpace === true
              ? "Space invite"
              : invite.isDm
                ? "Direct message"
                : "Channel invite"}
            {inviter !== undefined ? ` · from ${inviter}` : ""}
          </span>
        </div>
      </div>
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={busy}
          onClick={() => {
            accept.mutate(
              { idOrAlias: invite.roomId },
              {
                // Hand back the joined room + whether it's a space so the parent
                // routes: a space selects in the rail; a room/DM opens its
                // timeline. Trust the invite's isSpace too — the just-joined
                // room's state may not have synced its type yet.
                onSuccess: (room) => {
                  const acceptedIsSpace = room.isSpace || invite.isSpace === true;
                  onAccepted?.(
                    invite.isSpace === true ? { ...room, name: invite.name, isSpace: true } : room,
                    acceptedIsSpace,
                  );
                },
                onError: (err) => {
                  // A dead invite (room gone → NotFound) can never be accepted;
                  // self-heal by declining it so it stops cluttering the list.
                  // Other errors stay visible inline so the user can retry.
                  if (DataLayerError.is(err) && err.code === "NotFound") {
                    decline.mutate({ roomId: invite.roomId });
                  }
                },
              },
            );
          }}
        >
          {accept.isPending ? "Accepting…" : "Accept"}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => {
            decline.mutate({ roomId: invite.roomId });
          }}
        >
          {decline.isPending ? "Declining…" : "Decline"}
        </Button>
      </div>
      {accept.isError && <InlineError>{accept.error.message}</InlineError>}
      {decline.isError && <InlineError>{decline.error.message}</InlineError>}
    </li>
  );
}
