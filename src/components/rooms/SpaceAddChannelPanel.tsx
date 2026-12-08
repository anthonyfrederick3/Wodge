import { useState } from "react";
import { useAddRoomToSpace } from "../../hooks/rooms/useSpaceChildren";
import { InlineError } from "../primitives/InlineError";
import { TabBar } from "../primitives/TabBar";
import { ManageSpaceRooms } from "./ManageSpaceRooms";
import { NewRoomForm } from "./NewRoomForm";

type Tab = "create" | "existing";

const TABS: { id: Tab; label: string }[] = [
  { id: "create", label: "Create new" },
  { id: "existing", label: "Add existing" },
];

/**
 * The "Add channel" modal body opened from inside a space: create a channel
 * that lands straight in this space, or tick channels you're already in to add
 * them. Before this, a channel could only be created on Home and then attached
 * through Manage space → Rooms, which nobody found.
 *
 * A created channel goes to `onCreated` once it is attached (the shell opens
 * it). If creating works but attaching fails, the channel still exists, so the
 * error says where to find it rather than implying nothing happened.
 */
export function SpaceAddChannelPanel({
  spaceId,
  spaceName,
  onCreated,
}: {
  spaceId: string;
  spaceName: string;
  onCreated: (roomId: string) => void;
}) {
  const [tab, setTab] = useState<Tab>("create");
  const attach = useAddRoomToSpace(spaceId);
  const [attachFailed, setAttachFailed] = useState(false);

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-sm text-fg-muted">
        Channels in {spaceName} show up for everyone in the space when they pick it in the left
        rail.
      </p>
      <TabBar
        tabs={TABS}
        active={tab}
        onSelect={(next) => {
          setTab(next);
          setAttachFailed(false);
        }}
      />
      {tab === "create" ? (
        <>
          <NewRoomForm
            onCreated={(roomId) => {
              setAttachFailed(false);
              attach.mutate(
                { roomId, suggested: false },
                {
                  onSuccess: () => {
                    onCreated(roomId);
                  },
                  onError: () => {
                    setAttachFailed(true);
                  },
                },
              );
            }}
          />
          {attachFailed && (
            <InlineError>
              The channel was created, but couldn't be added to {spaceName}. It's on Home; add it
              from the “Add existing” tab.
            </InlineError>
          )}
        </>
      ) : (
        <ManageSpaceRooms spaceId={spaceId} />
      )}
    </div>
  );
}
