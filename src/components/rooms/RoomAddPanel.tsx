import { useState } from "react";
import { TabBar } from "../primitives/TabBar";
import { NewRoomForm } from "./NewRoomForm";
import { RoomSearch } from "./RoomSearch";

type Tab = "create" | "join";

const TABS: { id: Tab; label: string }[] = [
  { id: "create", label: "Create" },
  { id: "join", label: "Join" },
];

/**
 * The "Add room" modal body: create a room (`NewRoomForm`) or join an existing
 * one from the directory (`RoomSearch`). Both hand the room id to `onDone` (the
 * shell navigates + closes). The modal title supplies the noun, so the tabs are
 * just the verb (and don't collide with the form's "Create room" submit button).
 */
export function RoomAddPanel({ onDone }: { onDone: (roomId: string) => void }) {
  const [tab, setTab] = useState<Tab>("create");
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <TabBar tabs={TABS} active={tab} onSelect={setTab} />
      {tab === "create" ? <NewRoomForm onCreated={onDone} /> : <RoomSearch onJoined={onDone} />}
    </div>
  );
}
