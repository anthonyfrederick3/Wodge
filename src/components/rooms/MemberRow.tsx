import type { MemberDTO } from "@chat/contracts/dtos/admin";
import { MediaAvatar } from "../primitives/MediaAvatar";
import { MemberActions } from "./MemberActions";

/**
 * One member-list row's content: avatar (with presence dot) + display name, plus
 * the moderation menu when `moderatable`. Shared by the room-info member list and
 * the manage-space People list — each wraps it in its own `<li>` (they differ
 * only in padding). The caller computes `moderatable` (whether it outranks the
 * member); the homeserver remains the authority on the action itself.
 */
export function MemberRow({
  member,
  roomId,
  moderatable,
  ownLevel,
}: {
  member: MemberDTO;
  roomId: string;
  moderatable: boolean;
  ownLevel: number;
}) {
  return (
    <>
      <MediaAvatar
        name={member.displayName}
        mxc={member.avatarMxc}
        presence={member.presence}
        size="sm"
      />
      <span className="min-w-0 flex-1 truncate text-sm">{member.displayName}</span>
      {moderatable && <MemberActions roomId={roomId} member={member} ownLevel={ownLevel} />}
    </>
  );
}
