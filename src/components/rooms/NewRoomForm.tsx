import { useEncryptionState } from "../../hooks/encryption/useEncryption";
import { useCreateRoom } from "../../hooks/rooms/useCreateRoom";
import { isEncryptionReadyForRoom } from "../../lib/encryption";
import { CreateEntityForm } from "./CreateEntityForm";

/**
 * Create a new room: a thin wrapper over {@link CreateEntityForm} supplying the
 * create-room hook and room-specific copy. Hands the new room id to `onCreated`
 * (the App navigates to it). Always shows the encrypt-room toggle; it's disabled
 * with a hint until the account's E2EE is ready (rather than hidden — so the
 * option is discoverable, and the room can still be encrypted later from settings).
 */
export function NewRoomForm({ onCreated }: { onCreated: (roomId: string) => void }) {
  const create = useCreateRoom();
  const encryption = useEncryptionState();
  // The toggle is only *usable* once the account's E2EE is fully set up + usable —
  // not merely "crypto loaded" — via the same predicate the data layer enforces,
  // so the UI and the create-room invariant can't drift.
  const canCreateEncrypted =
    encryption.data !== undefined && isEncryptionReadyForRoom(encryption.data);
  return (
    <CreateEntityForm
      create={create}
      nameLabel="Channel name"
      submitLabel="Create channel"
      privateHint="Invite-only."
      publicHint="Anyone can join (directory listing depends on your server)."
      showEncryptionToggle
      encryptionReady={canCreateEncrypted}
      onCreated={(room) => {
        onCreated(room.id);
      }}
    />
  );
}
