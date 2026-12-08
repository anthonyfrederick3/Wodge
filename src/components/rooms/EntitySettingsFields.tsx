import { useId } from "react";
import { Input } from "../primitives/Input";
import { VisibilityToggle } from "../primitives/VisibilityToggle";
import { TEXTAREA_CLASSES, type EntitySettings } from "./entity-settings";

/**
 * The name / description / visibility fields shared by the room and space
 * settings forms. State + the derived patch live in `useEntitySettings`; this is
 * just the presentation, with the noun and copy supplied by the caller (so the
 * two forms differ only in wording + their own gating/footer around it).
 */
export function EntitySettingsFields({
  settings,
  noun,
  descriptionPlaceholder,
  privateHint,
  publicHint,
}: {
  settings: EntitySettings;
  /** Capitalized noun for field labels, e.g. "Room" or "Space". */
  noun: string;
  descriptionPlaceholder: string;
  privateHint: string;
  publicHint: string;
}) {
  const nameId = useId();
  const topicId = useId();
  return (
    <>
      <label htmlFor={nameId} className="flex flex-col gap-1 text-xs font-medium text-fg-muted">
        Name
        <Input
          id={nameId}
          value={settings.name}
          onChange={(e) => {
            settings.setName(e.target.value);
          }}
          aria-label={`${noun} name`}
          invalid={settings.trimmedName.length === 0}
        />
      </label>

      <label htmlFor={topicId} className="flex flex-col gap-1 text-xs font-medium text-fg-muted">
        Description
        <textarea
          id={topicId}
          value={settings.topic}
          onChange={(e) => {
            settings.setTopic(e.target.value);
          }}
          aria-label={`${noun} description`}
          rows={3}
          placeholder={descriptionPlaceholder}
          className={TEXTAREA_CLASSES}
        />
      </label>

      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-fg-muted">Visibility</span>
        <VisibilityToggle value={settings.visibility} onChange={settings.setVisibility} />
        <p className="px-1 text-xs text-fg-muted">
          {settings.visibility === "private" ? privateHint : publicHint}
        </p>
      </div>
    </>
  );
}
