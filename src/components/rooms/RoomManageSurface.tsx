import { useEffect, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { MemberDTO, PowerLevelsDTO } from "@chat/contracts/dtos/admin";
import type { RoomDetailDTO, RoomSettingsPatch } from "@chat/contracts/dtos/rooms";
import { QUERY_KEYS } from "../../lib/query";
import { useBannedMembers } from "../../hooks/rooms/useMembers";
import { useUpdateRoom } from "../../hooks/rooms/useUpdateRoom";
import { useEnableRoomEncryption } from "../../hooks/rooms/useEnableRoomEncryption";
import { useSetRoomAvatar } from "../../hooks/rooms/useSetRoomAvatar";
import { useSetInvitePowerLevel, useUnbanMember } from "../../hooks/rooms/useModeration";
import { useEncryptionState } from "../../hooks/encryption/useEncryption";
import { isEncryptionReadyForRoom } from "../../lib/encryption";
import { ADMIN_LEVEL, MANAGER_LEVEL, type RoomPowers } from "../../lib/rbac";
import { AuditLogView } from "../admin/AuditLogView";
import { Button } from "../primitives/Button";
import { ImageUploadButton } from "../primitives/ImageUploadButton";
import { InlineError } from "../primitives/InlineError";
import { MediaAvatar } from "../primitives/MediaAvatar";
import { TabBar } from "../primitives/TabBar";
import { EntitySettingsFields } from "./EntitySettingsFields";
import { useEntitySettings } from "./entity-settings";

/**
 * The room's ADMINISTRATION surface — the second of the info panel's two
 * surfaces, reached from "Manage room" and left by "← Back to people" (the same
 * back affordance the activities stack uses at every level).
 *
 * It exists so the panel's default surface can be about the room and the people
 * in it. Everything here is irreversible, rare, or both, and rendering it at the
 * same weight as the roster is what made the panel read as an admin console that
 * members happened to be able to open.
 *
 * Each block renders only when the viewer holds THAT power, in the order an
 * administrator reaches for them: what the room is, whether it's encrypted, who
 * may bring people in, who has been kept out, what has been done here.
 */
export function RoomManageSurface({
  roomId,
  room,
  pl,
  powers,
  onBack,
}: {
  roomId: string;
  room: RoomDetailDTO | undefined;
  pl: PowerLevelsDTO | undefined;
  powers: RoomPowers;
  onBack: () => void;
}) {
  return (
    <div className="flex flex-col">
      <div className="border-b border-border px-3 py-2">
        <Button variant="secondary" size="sm" onClick={onBack}>
          ← Back to people
        </Button>
      </div>
      {room !== undefined && (powers.settings || powers.avatar || powers.invitePolicy) && (
        <ManageSection heading="Room settings">
          <RoomSettingsForm
            room={room}
            canEdit={powers.settings}
            canEditAvatar={powers.avatar}
            // The policy field's power levels, present only when the viewer may
            // rewrite them — so the field cannot be rendered without them.
            invitePolicy={powers.invitePolicy ? pl : undefined}
          />
        </ManageSection>
      )}
      {room !== undefined && powers.encryption && (
        <ManageSection heading="Encryption">
          <EnableEncryption room={room} />
        </ManageSection>
      )}
      {powers.administration && <BannedSection roomId={roomId} />}
      {powers.administration && <AuditSection roomId={roomId} />}
    </div>
  );
}

/** One labelled block of the manage surface. */
function ManageSection({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <section aria-label={heading} className="flex flex-col gap-2 border-b border-border px-3 py-3">
      <h4 className="text-xs font-medium uppercase tracking-wide text-fg-muted">{heading}</h4>
      {children}
    </section>
  );
}

/** The three levels the owner asked for, named as the app already names roles. */
type InviteChoice = "admins" | "moderators" | "anyone";

/**
 * The level each option writes, for THIS room. "Anyone" is the room's own
 * `users_default`, not a hardcoded 0: a room that moves its member floor (below
 * zero, say) would otherwise be given a threshold that excludes the very people
 * the label promises — and an existing policy already sitting at that floor
 * would read as a custom level rather than as "Anyone".
 */
function inviteLevelsFor(pl: PowerLevelsDTO): Record<InviteChoice, number> {
  return {
    admins: ADMIN_LEVEL,
    moderators: MANAGER_LEVEL,
    anyone: pl.defaultUserLevel,
  };
}

/** Most restrictive first, so the row reads as a dial that opens left to right. */
const INVITE_CHOICES: { id: InviteChoice; label: string }[] = [
  { id: "admins", label: "Admins only" },
  { id: "moderators", label: "Admins and moderators" },
  { id: "anyone", label: "Anyone" },
];

/** One concern's fate from a Save. */
interface SaveOutcome {
  id: "settings" | "policy";
  ok: boolean;
  /** The layer's message for a refusal — already user-facing prose. */
  message?: string;
}

/** What each concern says when it lands, and when it doesn't. */
const SAVED_TEXT: Record<SaveOutcome["id"], string> = {
  settings: "Saved the room settings.",
  policy: "Saved who can invite.",
};
const FAILED_TEXT: Record<SaveOutcome["id"], string> = {
  settings: "Couldn’t save the room settings.",
  policy: "Couldn’t save who can invite.",
};

/** A refusal's user-facing reason; anything unrecognized still says something. */
function reasonFor(error: unknown): string {
  return error instanceof Error ? error.message : "Please try again.";
}

/**
 * The room as it reads once `patch` has been ACCEPTED by the homeserver.
 *
 * `updateRoom` writes exactly this join rule for the visibility it is given
 * (public → public, private → invite), so nothing here is a guess about what
 * the room now says.
 */
function applied(room: RoomDetailDTO, patch: RoomSettingsPatch): RoomDetailDTO {
  return {
    ...room,
    ...(patch.name === undefined ? {} : { name: patch.name }),
    ...(patch.topic === undefined ? {} : { topic: patch.topic }),
    ...(patch.visibility === undefined
      ? {}
      : { joinRule: patch.visibility === "public" ? ("public" as const) : ("invite" as const) }),
  };
}

/**
 * The room's settings: image, name, description, visibility, and who can invite.
 * Shares the field markup + minimal-patch logic with SpaceInfoForm via
 * `useEntitySettings` / `EntitySettingsFields`; the difference here is that each
 * control is gated on its OWN power level, so a viewer sees exactly the fields
 * they can write.
 *
 * Always open — this surface IS the editor, so there is no second "Edit settings"
 * click and nothing to close. "Discard" puts every field back to what the
 * room says.
 *
 * The image is the exception to Save: `setRoomAvatar` uploads the moment a file
 * is chosen (there is no draft of an upload), so it reports its own outcome
 * inline and is never part of a Save's outcome list.
 */
function RoomSettingsForm({
  room,
  canEdit,
  canEditAvatar,
  invitePolicy,
}: {
  room: RoomDetailDTO;
  canEdit: boolean;
  canEditAvatar: boolean;
  /** Power levels for the invite-policy field — absent when it doesn't apply. */
  invitePolicy: PowerLevelsDTO | undefined;
}) {
  const qc = useQueryClient();
  const update = useUpdateRoom(room.id);
  const setAvatar = useSetRoomAvatar(room.id);
  const setInviteLevel = useSetInvitePowerLevel(room.id);
  const settings = useEntitySettings(room);
  /**
   * The invite option the user has PICKED, TAGGED with the level the room had
   * when they picked it. A draft is made against a state of the room, and when
   * the room's own level moves — to the picked one, or anywhere else — that
   * ground is gone: showing the draft would mask what the room now says, and
   * saving it would overwrite a change the user never saw.
   *
   * Tagged rather than reconciled on the way past, because the room can move
   * twice between two renders (0 → 100 → 50) and a check that waits to SEE the
   * picked level would miss it and keep a draft that is now a lie.
   *
   * Cleared outright the moment a write lands, which is what keeps this field
   * honest: `sendStateEvent` does not update the SDK's local room state, so for
   * the sync round-trip afterwards the row reports the level the room still
   * reports rather than the one just accepted. Briefly behind, never wrong — and
   * NOT a "has the room caught up yet?" tracker, every form of which waits for
   * the reported level to move and wedges when another admin restores it.
   */
  const [draft, setDraft] = useState<{ pick: InviteChoice; from: number } | null>(null);
  const storedLevel = invitePolicy?.invite;
  const invitePick = draft !== null && draft.from === storedLevel ? draft.pick : null;
  const [outcomes, setOutcomes] = useState<SaveOutcome[]>([]);
  const [saving, setSaving] = useState(false);

  // A hidden draft must not come BACK. The tag alone only withholds it while the
  // levels differ, so a room that wanders away and returns (0 → 50 → 0) would
  // light up a choice the user made before either change and offer to save it.
  // Seen to be out of date, it is thrown away.
  useEffect(() => {
    if (draft !== null && draft.from !== storedLevel) setDraft(null);
  }, [draft, storedLevel]);

  // The same for the text fields: a demotion takes them off screen, and the
  // draft they were holding goes with them. Left in state, a later promotion —
  // or a permission that comes back on its own — would resurrect values the user
  // last saw long ago and hand them a Save button for them.
  useEffect(() => {
    if (canEdit) return;
    settings.reset();
    // `settings.reset` is a fresh closure every render, so depending on it would
    // reset the form on every keystroke. The permission is what gates this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canEdit]);

  const pickedLevel =
    invitePolicy === undefined || invitePick === null
      ? null
      : inviteLevelsFor(invitePolicy)[invitePick];
  // The level this Save will actually WRITE — nothing when the pick is the level
  // the room is already on. A policy write that changes nothing is still a real
  // state event in the room's history and a real line in its audit log, and "I
  // pressed Save on the name field" is not a policy change.
  const inviteLevel =
    pickedLevel === null || pickedLevel === invitePolicy?.invite ? null : pickedLevel;

  // What the text half has left to write. Nothing at all without `canEdit`: a
  // power-level change can revoke it while this surface stays open on another
  // power, and the fields vanish with it — but a draft typed before that would
  // still be sitting in state, and Save must not write what the user can no
  // longer see (the homeserver would refuse it anyway).
  const pending = canEdit ? settings.patch : {};
  const settingsChanged = Object.keys(pending).length > 0;
  // The blank-name rule applies only where the name field is actually in play —
  // a viewer who can only set the policy must not be blocked by a room whose
  // name they can't see or fix.
  const nameOk = !canEdit || settings.trimmedName.length > 0;
  const dirty = settingsChanged || invitePick !== null;
  const canSave = (settingsChanged || inviteLevel !== null) && nameOk && !saving;
  // Nothing to commit means no footer at all: an avatar-only editor uploads on
  // pick, so a Save there would be a button that can never do anything.
  const commits = canEdit || invitePolicy !== undefined;

  const save = async (): Promise<void> => {
    setSaving(true);
    setOutcomes([]);
    // Captured at SUBMIT time: the fields stay live while the writes run, so
    // everything below has to be about what was actually sent rather than about
    // whatever the form says by the time a round trip returns.
    const patch = pending;
    const submitted = draft;
    // The room record this Save is computed against — what the cache patch below
    // is allowed to replace, and nothing else.
    const base = room;
    const results: SaveOutcome[] = [];
    // SEQUENTIAL, and each caught on its own: these are two different state
    // events under two different power levels, so the homeserver can accept one
    // and refuse the other. One blanket "Couldn't save" would claim the accepted
    // one never landed — and would leave the user re-sending it to find out.
    if (settingsChanged) {
      try {
        await update.mutateAsync(patch);
        results.push({ id: "settings", ok: true });
        // The homeserver took it, so the room's own record stops saying
        // otherwise. `sendStateEvent` does not update the SDK's local state
        // until sync lands, and this editor stays open across that gap: left
        // alone, it would go on offering to write what was just accepted, and
        // would carry that write along into the NEXT Save — a second state
        // event, a second audit line, and a chance to overwrite whatever
        // another admin did in between. Not an optimistic guess: this is the
        // value the server confirmed, and the next sync overwrites it like any
        // other refresh.
        //
        // ONLY over the record we wrote against. Something newer can land while
        // the request is in flight (another admin's rename, arriving as a
        // room.updated refetch), and stamping our submitted value over it would
        // leave the whole app — header included — showing a name we cannot
        // prove is current, with no refetch owed to correct it.
        qc.setQueryData<RoomDetailDTO>(QUERY_KEYS.room(room.id), (prev) =>
          prev === base ? applied(prev, patch) : prev,
        );
      } catch (error) {
        results.push({ id: "settings", ok: false, message: reasonFor(error) });
      }
    }
    if (inviteLevel !== null) {
      // REVALIDATED at the last moment. This write queues behind the settings
      // one, and that round trip is exactly long enough for another admin to
      // move the policy: the draft is retired on screen by then, but the level
      // captured at submit would still be sent — overwriting a change the user
      // never saw with one they can no longer see either. Read from the cache
      // rather than from this closure, which only knows the render it was made
      // in.
      const now = qc.getQueryData<PowerLevelsDTO>(QUERY_KEYS.powerLevels(room.id))?.invite;
      if (submitted !== null && now !== undefined && now !== submitted.from) {
        results.push({
          id: "policy",
          ok: false,
          message: "Someone else changed it while this was saving. Check it and choose again.",
        });
        setDraft(null);
        setSaving(false);
        setOutcomes(results);
        return;
      }
      try {
        await setInviteLevel.mutateAsync(inviteLevel);
        results.push({ id: "policy", ok: true });
        // Only on success. A refusal keeps the draft, so the retry is one click
        // and the form still shows what the user was trying to set. (Nothing
        // else can have been chosen meanwhile — the fields are locked for the
        // length of the commit.)
        setDraft(null);
      } catch (error) {
        results.push({ id: "policy", ok: false, message: reasonFor(error) });
      }
    }
    setSaving(false);
    setOutcomes(results);
  };

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSave) return;
        void save();
      }}
    >
      {canEditAvatar && (
        <>
          <div className="flex items-center gap-3">
            <MediaAvatar name={room.name} mxc={room.avatarMxc} size="md" />
            <ImageUploadButton
              ariaLabel="Room image"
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
        </>
      )}

      {/* LOCKED while the commit runs — the same rule the invite field follows,
          for the same reason. Left live, an edit made during the round trip
          races the answer to the one that was sent: a policy chosen meanwhile
          is tagged against a level the accepted write is about to replace, and
          a field typed back to its old value looks untouched to the refresh
          that follows. Both end as a change the user made and the form quietly
          dropped. `min-w-0` because a fieldset will not shrink below its
          content otherwise, and this panel is 256px wide. */}
      <fieldset
        disabled={saving}
        className="flex min-w-0 flex-col gap-2 border-0 p-0 disabled:opacity-60"
      >
        {canEdit && (
          <EntitySettingsFields
            settings={settings}
            noun="Room"
            descriptionPlaceholder="What's this room about?"
            privateHint="Invite-only."
            publicHint="Anyone can join (directory listing depends on your server)."
          />
        )}

        {invitePolicy !== undefined && (
          <InvitePolicyField
            pl={invitePolicy}
            pick={invitePick}
            onPick={(id) => {
              // Choosing the level the room is already on is not an edit, so it
              // is recorded as no draft at all: the field still shows that
              // option as active (it falls back to the stored level), but the
              // form does not sit dirty afterwards offering to discard nothing.
              const level = inviteLevelsFor(invitePolicy)[id];
              setDraft(
                level === invitePolicy.invite ? null : { pick: id, from: invitePolicy.invite },
              );
            }}
          />
        )}
      </fieldset>

      {commits && (
        // WRAPPING, not overflowing. This panel is 256px wide in the room view
        // and narrower on a phone; a row of two buttons that cannot wrap makes
        // the whole panel scroll sideways, which costs every other thing in it.
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            size="sm"
            loading={saving}
            loadingLabel="Saving…"
            disabled={!canSave}
          >
            Save
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!dirty || saving}
            onClick={() => {
              settings.reset();
              setDraft(null);
              setOutcomes([]);
            }}
          >
            Discard
          </Button>
        </div>
      )}
      {outcomes.length > 0 && (
        // Per concern, for the same reason the invite batch reports per id: a
        // commit spanning two writes has no single outcome, and a stack of
        // toasts would drift away from the fields they refer to.
        <ul aria-label="Save results" className="flex flex-col gap-0.5">
          {outcomes.map((outcome) => (
            <li key={outcome.id}>
              {outcome.ok ? (
                <p className="text-xs break-words text-fg-muted">{SAVED_TEXT[outcome.id]}</p>
              ) : (
                <InlineError>
                  {/* A homeserver's reason can be one long unbroken string; in a
                      256px panel that is a sideways scrollbar for everyone. */}
                  <span className="break-words">
                    {FAILED_TEXT[outcome.id]} {outcome.message}
                  </span>
                </InlineError>
              )}
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}

/**
 * The room's invite policy — Matrix's `m.room.power_levels.invite`, which the
 * HOMESERVER enforces for every client, not an app-local setting — as a field in
 * the settings form. Picking an option changes the FORM, not the room; Save
 * commits it, Discard throws it away. It used to write on click, which
 * made a policy change (a state event, an audit entry) as cheap as a mis-click.
 *
 * Only levels within the viewer's own are offered: the room-version rules refuse
 * a power-levels write whose NEW value outranks the sender, so showing "Admins
 * only" to a moderator would be showing a button the homeserver rejects.
 *
 * A stored level that is none of the three (25, say — another client's doing) is
 * NOT rounded into the nearest option. Rounding would show a policy the room
 * does not have, and Save would silently rewrite it. Nothing is marked active
 * and a line states the actual level, so choosing an option is a visible
 * replacement rather than a correction the user never asked for.
 */
function InvitePolicyField({
  pl,
  pick,
  onPick,
}: {
  pl: PowerLevelsDTO;
  pick: InviteChoice | null;
  onPick: (id: InviteChoice) => void;
}) {
  const levels = inviteLevelsFor(pl);
  const offered = INVITE_CHOICES.filter(({ id }) => levels[id] <= pl.ownLevel);
  // Deduplicated BY LEVEL. A room whose member floor sits on a role threshold
  // (`users_default: 50`) makes two labels the same policy — and rendering both
  // leaves one of them marked inactive next to its active twin, doing nothing
  // when clicked because it commits the level the room already has. The first
  // survives, so the option is named for the role that level actually is.
  const choices = offered.filter(
    ({ id }, i) => offered.findIndex((c) => levels[c.id] === levels[id]) === i,
  );
  const stored = choices.find(({ id }) => levels[id] === pl.invite);

  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium text-fg-muted">Who can invite</span>
      <TabBar<InviteChoice> tabs={choices} active={pick ?? stored?.id ?? null} onSelect={onPick} />
      {stored === undefined && (
        <p className="px-1 text-xs text-fg-muted">
          Set to level {pl.invite}, which is none of these. Choosing one replaces it.
        </p>
      )}
    </div>
  );
}

/**
 * The one-way "Enable encryption" affordance. Encryption is IRREVERSIBLE, so it's
 * a deliberate confirm, gated on the power to send `m.room.encryption` AND on the
 * user's own E2EE being set up (you need it to send once the room is encrypted).
 *
 * Whether the room IS encrypted is stated by the posture row on the people
 * surface, so this is only the ACT of turning it on — the informational branches
 * that used to live here would now be the same fact said twice, in two places
 * that can drift.
 */
function EnableEncryption({ room }: { room: RoomDetailDTO }) {
  const encryption = useEncryptionState();
  const enable = useEnableRoomEncryption(room.id);
  const [confirming, setConfirming] = useState(false);
  const ready = encryption.data !== undefined && isEncryptionReadyForRoom(encryption.data);

  return (
    <div className="flex flex-col gap-2">
      {confirming ? (
        <div className="flex flex-col gap-2 rounded-md border border-border p-2">
          <span className="text-xs text-fg-muted">
            Turns on end-to-end encryption for this room. This{" "}
            <strong className="text-fg">can’t be undone</strong>. Existing messages stay readable;
            new messages will be encrypted.
          </span>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="danger"
              size="sm"
              disabled={enable.isPending}
              onClick={() => {
                enable.mutate(undefined, {
                  onSuccess: () => {
                    setConfirming(false);
                  },
                });
              }}
            >
              {enable.isPending ? "Enabling…" : "Enable encryption"}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={enable.isPending}
              onClick={() => {
                setConfirming(false);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button
          variant="secondary"
          size="sm"
          disabled={!ready}
          onClick={() => {
            setConfirming(true);
          }}
        >
          Enable encryption
        </Button>
      )}
      {!ready && (
        <span className="text-xs text-fg-muted">
          Finish setting up encryption on your account first — you need it to send in an encrypted
          room.
        </span>
      )}
      {enable.isError && <InlineError>Couldn’t enable encryption. Please try again.</InlineError>}
    </div>
  );
}

/**
 * The banned-members list with an Unban action. Renders nothing when no one is
 * banned, so it stays out of the way for the common case.
 */
function BannedSection({ roomId }: { roomId: string }) {
  const banned = useBannedMembers(roomId);
  const items = banned.data ?? [];
  if (items.length === 0) return null;
  return (
    <section aria-label="Banned" className="border-b border-border pb-2">
      <h4 className="px-3 pb-1 pt-3 text-xs font-medium uppercase tracking-wide text-fg-muted">
        Banned · {items.length}
      </h4>
      <ul>
        {items.map((member) => (
          <li key={member.userId}>
            <BannedRow roomId={roomId} member={member} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * This room's audit log, collapsed by default so it doesn't fetch or take space
 * until opened. The viewer refreshes itself on `audit.emitted`.
 */
function AuditSection({ roomId }: { roomId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label="Audit log" className="pb-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          setOpen((v) => !v);
        }}
        className="flex w-full items-center justify-between px-3 pb-1 pt-3 text-xs font-medium uppercase tracking-wide text-fg-muted hover:text-fg"
      >
        Audit log
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
      </button>
      {open && <AuditLogView roomId={roomId} enabled={open} />}
    </section>
  );
}

function BannedRow({ roomId, member }: { roomId: string; member: MemberDTO }) {
  const unban = useUnbanMember();
  return (
    <div className="flex items-center gap-2 px-3 py-1.5">
      <MediaAvatar name={member.displayName} mxc={member.avatarMxc} size="sm" />
      <span className="min-w-0 flex-1 truncate text-sm">{member.displayName}</span>
      <Button
        variant="secondary"
        size="sm"
        disabled={unban.isPending}
        onClick={() => {
          unban.mutate({ roomId, userId: member.userId });
        }}
      >
        {unban.isPending ? "Unbanning…" : "Unban"}
      </Button>
    </div>
  );
}
