import { useState } from "react";
import type { RoomDetailDTO, RoomSettingsPatch } from "@chat/contracts/dtos/rooms";
import type { Visibility } from "../primitives/VisibilityToggle";

/** Shared textarea styling for the room/space description field. */
export const TEXTAREA_CLASSES =
  "w-full resize-y rounded-md border border-border bg-surface px-3 py-2 text-base text-fg placeholder:text-fg-muted transition-colors hover:border-border-strong disabled:cursor-not-allowed disabled:opacity-60";

/** A non-public join rule maps to the "private" toggle. */
export function visibilityOf(joinRule: RoomDetailDTO["joinRule"]): Visibility {
  return joinRule === "public" ? "public" : "private";
}

/** Editable name/description/visibility state + the derived minimal patch. */
export interface EntitySettings {
  name: string;
  setName: (value: string) => void;
  topic: string;
  setTopic: (value: string) => void;
  visibility: Visibility;
  setVisibility: (value: Visibility) => void;
  trimmedName: string;
  /** Only the changed fields — an unchanged field is never rewritten. */
  patch: RoomSettingsPatch;
  hasChanges: boolean;
  /**
   * Put every field back to what the entity says. For an editor that is always
   * on screen (the room's manage surface), discarding is the only way out of a
   * half-made edit — there is no dialog to close.
   */
  reset: () => void;
}

/**
 * Form state for editing a room or space's name, description, and visibility (a
 * Space is a room, so both go through `updateRoom`). Builds a minimal
 * `RoomSettingsPatch`, seeded from the entity. Shared by `RoomSettingsForm` (in
 * RoomInfoPanel) and `SpaceInfoForm` so the patch rule lives in one place.
 *
 * An UNTOUCHED field follows the entity when the entity changes underneath it.
 * Both these editors can sit open across a change to the room — another admin
 * renames it, or our own save comes back through the cache — and a field seeded
 * once would then hold a stale value that reads as an unsaved edit and that the
 * next Save would write back OVER the newer one, quietly undoing someone else's
 * change. A field the user has touched is their draft and is left alone.
 */
export function useEntitySettings(entity: RoomDetailDTO): EntitySettings {
  const [name, setName] = useState(entity.name);
  const [topic, setTopic] = useState(entity.topic ?? "");
  const baseVisibility = visibilityOf(entity.joinRule);
  const [visibility, setVisibility] = useState<Visibility>(baseVisibility);
  // The entity these fields were last measured against. Set during render (the
  // documented way to adjust state to a prop change): React re-runs this render
  // with the new values before committing, so nothing below sees the old ones.
  const [seen, setSeen] = useState(entity);
  if (seen !== entity) {
    setSeen(entity);
    if (name === seen.name) setName(entity.name);
    if (topic === (seen.topic ?? "")) setTopic(entity.topic ?? "");
    if (visibility === visibilityOf(seen.joinRule)) setVisibility(baseVisibility);
  }

  const trimmedName = name.trim();
  const patch: RoomSettingsPatch = {};
  if (trimmedName !== entity.name) patch.name = trimmedName;
  if (topic !== (entity.topic ?? "")) patch.topic = topic;
  if (visibility !== baseVisibility) patch.visibility = visibility;

  return {
    name,
    setName,
    topic,
    setTopic,
    visibility,
    setVisibility,
    trimmedName,
    patch,
    hasChanges: Object.keys(patch).length > 0,
    reset: () => {
      setName(entity.name);
      setTopic(entity.topic ?? "");
      setVisibility(baseVisibility);
    },
  };
}
