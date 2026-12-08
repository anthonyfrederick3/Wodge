import { useState } from "react";
import { usePowerLevels } from "../../hooks/rooms/useMembers";
import { canManageSpace } from "../../lib/rbac";
import { Dialog } from "../primitives/Dialog";
import { PlusIcon } from "../primitives/icons";
import { ManageSpaceMembers } from "./ManageSpaceMembers";
import { SpaceAddChannelPanel } from "./SpaceAddChannelPanel";

/**
 * Under a space's channel list, for the people who run the space: **Add
 * channel** and **Invite people**, the two things a space needs, without going
 * through ⋯ → Manage space.
 *
 * Members who can't manage the space see nothing here.
 */
export function SpaceQuickActions({
  spaceId,
  spaceName,
  onChannelCreated,
}: {
  spaceId: string;
  spaceName: string;
  onChannelCreated: (roomId: string) => void;
}) {
  const powerLevels = usePowerLevels(spaceId);
  const [open, setOpen] = useState<"channel" | "people" | null>(null);

  if (!canManageSpace(powerLevels.data)) return null;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-1">
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={() => {
            setOpen("channel");
          }}
          className="flex items-center gap-1.5 rounded px-2 py-1 text-xs font-medium text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg"
        >
          <PlusIcon />
          Add channel
        </button>
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={() => {
            setOpen("people");
          }}
          className="flex items-center gap-1.5 rounded px-2 py-1 text-xs font-medium text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg"
        >
          <PlusIcon />
          Invite people
        </button>
      </div>

      <Dialog
        open={open === "channel"}
        onClose={() => {
          setOpen(null);
        }}
        title={`Add a channel to ${spaceName}`}
      >
        <SpaceAddChannelPanel
          spaceId={spaceId}
          spaceName={spaceName}
          onCreated={(roomId) => {
            setOpen(null);
            onChannelCreated(roomId);
          }}
        />
      </Dialog>
      <Dialog
        open={open === "people"}
        onClose={() => {
          setOpen(null);
        }}
        title={`People in ${spaceName}`}
      >
        <ManageSpaceMembers spaceId={spaceId} />
      </Dialog>
    </div>
  );
}
