import { useState } from "react";
import { usePowerLevels } from "../../hooks/rooms/useMembers";
import { useLeaveRoom } from "../../hooks/rooms/useMembership";
import { canManageSpace } from "../../lib/rbac";
import { ActionMenu, ActionMenuItem } from "../primitives/ActionMenu";
import { Dialog } from "../primitives/Dialog";
import { ManageSpace } from "./ManageSpace";

/**
 * The space header's `⋯` menu. **Leave space** is available to every member;
 * **Manage space** (opens the manage screen) appears only for members with the
 * power to edit space state. Leaving drops the space from the rail and calls
 * `onLeft` so the shell returns Home.
 */
export function SpaceActionsMenu({ spaceId, onLeft }: { spaceId: string; onLeft: () => void }) {
  const powerLevels = usePowerLevels(spaceId);
  const leave = useLeaveRoom();
  const [manageOpen, setManageOpen] = useState(false);

  const canManage = canManageSpace(powerLevels.data);

  return (
    <>
      <ActionMenu label="Space actions">
        {canManage && (
          <ActionMenuItem
            onSelect={() => {
              setManageOpen(true);
            }}
          >
            Manage space
          </ActionMenuItem>
        )}
        <ActionMenuItem
          danger
          onSelect={() => {
            leave.mutate({ roomId: spaceId }, { onSuccess: onLeft });
          }}
        >
          Leave space
        </ActionMenuItem>
      </ActionMenu>
      <Dialog
        open={manageOpen}
        onClose={() => {
          setManageOpen(false);
        }}
        title="Manage space"
      >
        <ManageSpace spaceId={spaceId} />
      </Dialog>
    </>
  );
}
