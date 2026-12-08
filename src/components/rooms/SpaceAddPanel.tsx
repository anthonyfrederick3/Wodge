import { useState } from "react";
import type { SpaceDTO } from "@chat/contracts/dtos/spaces";
import { TabBar } from "../primitives/TabBar";
import { NewSpaceForm } from "./NewSpaceForm";
import type { SpaceSelection } from "./SpaceRail";
import { SpaceSearch } from "./SpaceSearch";

type Tab = "create" | "join";

const TABS: { id: Tab; label: string }[] = [
  { id: "create", label: "Create" },
  { id: "join", label: "Join" },
];

/**
 * The "Add space" modal body: create a space (`NewSpaceForm`) or discover + join
 * an existing one (`SpaceSearch`). A created space goes to `onSpaceCreated`, a
 * joined one to `onSpaceJoined` (the shell selects it in the rail). The modal
 * title supplies the noun, so the tabs are just the verb.
 */
export function SpaceAddPanel({
  onSpaceCreated,
  onSpaceJoined,
}: {
  onSpaceCreated: (space: SpaceDTO) => void;
  onSpaceJoined: (space: SpaceSelection) => void;
}) {
  const [tab, setTab] = useState<Tab>("create");
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {/* Nothing else in the app says what a space is, so say it where one is made. */}
      <p className="text-sm text-fg-muted">
        A space groups the channels and people for one team or group. Pick it in the left rail to
        see just its channels. A new space starts with a #general channel.
      </p>
      <TabBar tabs={TABS} active={tab} onSelect={setTab} />
      {tab === "create" ? (
        <NewSpaceForm onCreated={onSpaceCreated} />
      ) : (
        <SpaceSearch onJoined={onSpaceJoined} />
      )}
    </div>
  );
}
