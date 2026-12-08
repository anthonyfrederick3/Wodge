import type { SpaceDTO } from "@chat/contracts/dtos/spaces";
import { useCreateSpace } from "../../hooks/rooms/useCreateSpace";
import { CreateEntityForm } from "./CreateEntityForm";

/**
 * Create a new Space: a thin wrapper over {@link CreateEntityForm} supplying the
 * create-space hook and space-specific copy (the invite list brings sub-org
 * members in). Hands the new `SpaceDTO` to `onCreated` (the shell selects it in
 * the rail). A space holds no timeline; rooms are added to it in a later step.
 */
export function NewSpaceForm({ onCreated }: { onCreated: (space: SpaceDTO) => void }) {
  const create = useCreateSpace();
  return (
    <CreateEntityForm
      create={create}
      nameLabel="Space name"
      submitLabel="Create space"
      privateHint="Invite-only — for a specific sub-org."
      publicHint="Anyone can discover and join (directory listing depends on your server)."
      onCreated={onCreated}
    />
  );
}
