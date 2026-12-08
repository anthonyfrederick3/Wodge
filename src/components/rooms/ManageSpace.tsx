import type { ReactNode } from "react";
import { useRoom } from "../../hooks/rooms/useRoom";
import { usePowerLevels } from "../../hooks/rooms/useMembers";
import { canManageSpace } from "../../lib/rbac";
import { ManageSpaceMembers } from "./ManageSpaceMembers";
import { ManageSpaceRooms } from "./ManageSpaceRooms";
import { SpaceInfoForm } from "./SpaceInfoForm";

/** A titled section divider within the manage screen. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-t border-border pt-4">
      <h3 className="text-xs font-medium uppercase tracking-wide text-fg-muted">{title}</h3>
      {children}
    </section>
  );
}

/**
 * The Manage-space screen body (rendered inside a Dialog — full-screen on
 * mobile, which scrolls). One screen rather than tabs: name + description at the
 * top, then the space's rooms, then its people. People + rooms are power-gated by
 * the homeserver; the gear that opens this is already gated to managers.
 */
export function ManageSpace({ spaceId }: { spaceId: string }) {
  // A Space is a room — getRoom resolves it (name / description / join rule) for
  // the editable Info form.
  const space = useRoom(spaceId);
  // Gate the privileged controls here, not only at the menu that opens this —
  // the manage console mounts ManageSpace directly, so a non-manager could
  // otherwise reach invite / add-remove-room / settings controls.
  const canManage = canManageSpace(usePowerLevels(spaceId).data);

  return (
    <div className="flex flex-col gap-4">
      {space.data ? (
        canManage ? (
          <SpaceInfoForm space={space.data} />
        ) : (
          // Read-only info for non-managers.
          <div className="flex flex-col gap-1">
            <h2 className="text-sm font-semibold">{space.data.name}</h2>
            <p className="whitespace-pre-wrap text-sm text-fg-muted">
              {space.data.topic ?? "No description"}
            </p>
          </div>
        )
      ) : (
        <p className="text-sm text-fg-muted">
          {space.isError ? "Couldn't load this space." : "Loading…"}
        </p>
      )}

      {/* Adding/removing rooms is a manager-only action. */}
      {canManage && (
        <Section title="Rooms">
          <ManageSpaceRooms spaceId={spaceId} />
        </Section>
      )}

      <Section title="People">
        <ManageSpaceMembers spaceId={spaceId} />
      </Section>
    </div>
  );
}
