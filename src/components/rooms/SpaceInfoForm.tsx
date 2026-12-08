import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { useSetRoomAvatar } from "../../hooks/rooms/useSetRoomAvatar";
import { useUpdateRoom } from "../../hooks/rooms/useUpdateRoom";
import { Button } from "../primitives/Button";
import { InlineError } from "../primitives/InlineError";
import { MediaAvatar } from "../primitives/MediaAvatar";
import { ImageUploadButton } from "../primitives/ImageUploadButton";
import { EntitySettingsFields } from "./EntitySettingsFields";
import { useEntitySettings } from "./entity-settings";

/**
 * The Manage-space "Info" section: edit a space's name, description, visibility,
 * and image (a Space is a room, so this reuses `updateRoom`). Space managers can
 * edit everything (no per-field gating, unlike RoomSettingsForm). Seeded from the
 * loaded space; failures surface inline.
 */
export function SpaceInfoForm({ space }: { space: RoomDetailDTO }) {
  const update = useUpdateRoom(space.id);
  const setAvatar = useSetRoomAvatar(space.id);
  const settings = useEntitySettings(space);
  const canSave = settings.hasChanges && settings.trimmedName.length > 0 && !update.isPending;

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSave) return;
        update.mutate(settings.patch);
      }}
    >
      <div className="flex items-center gap-3">
        <MediaAvatar name={space.name} mxc={space.avatarMxc} size="md" />
        <ImageUploadButton
          ariaLabel="Space image"
          disabled={setAvatar.isPending}
          onFile={(file) => {
            setAvatar.mutate(file);
          }}
          className="cursor-pointer rounded-md border border-border px-2 py-1 text-xs font-medium text-fg-muted transition-colors hover:text-fg"
        >
          {setAvatar.isPending ? "Uploading…" : "Change image"}
        </ImageUploadButton>
      </div>
      {setAvatar.isError && <InlineError>{setAvatar.error.message}</InlineError>}

      <EntitySettingsFields
        settings={settings}
        noun="Space"
        descriptionPlaceholder="What's this space for?"
        privateHint="Invite-only — for a specific sub-org."
        publicHint="Anyone can discover and join."
      />

      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={!canSave}>
          {update.isPending ? "Saving…" : "Save"}
        </Button>
        {update.isSuccess && !settings.hasChanges && (
          <span className="text-xs text-fg-muted">Saved.</span>
        )}
      </div>
      {update.isError && <InlineError>{update.error.message}</InlineError>}
    </form>
  );
}
