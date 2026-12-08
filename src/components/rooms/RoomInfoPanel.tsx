import { useEffect, useRef, useState, type ReactNode } from "react";
import type { MemberDTO, PowerLevelsDTO, RoleLevel } from "@chat/contracts/dtos/admin";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { useMyUserId } from "../../hooks/auth/useSession";
import { MEMBER_PAGE_LIMIT, useMembers, usePowerLevels } from "../../hooks/rooms/useMembers";
import { useRoom } from "../../hooks/rooms/useRoom";
import { useInviteUser } from "../../hooks/rooms/useMembership";
import { parseInviteList } from "../../lib/format";
import { canInvite, canModerate, roomPowersFor } from "../../lib/rbac";
import { AsyncStates } from "../primitives/AsyncStates";
import { Button } from "../primitives/Button";
import { InlineError } from "../primitives/InlineError";
import { Input } from "../primitives/Input";
import { PeoplePicker } from "./PeoplePicker";
import { MemberRow } from "./MemberRow";
import { RoomManageSurface } from "./RoomManageSurface";
import { LockIcon } from "../primitives/icons";
import {
  excludeServiceAccounts,
  selectServiceAccounts,
  useServiceAccounts,
} from "./useServiceAccounts";

const ROLE_SECTIONS: { role: RoleLevel; heading: string }[] = [
  { role: "admin", heading: "Admins" },
  { role: "moderator", heading: "Moderators" },
  { role: "member", heading: "Members" },
];

/**
 * Above this many members, scanning the roster stops being reading and starts
 * being searching — that is where a filter earns the row it costs. Below it, the
 * field would be a permanent control for a list you can already see all of.
 */
const FILTER_THRESHOLD = 12;

/**
 * The room's info panel, in TWO surfaces.
 *
 * **About & people** is what opening the panel means: what this room is, how it
 * behaves (the posture row), and who is in it. Nine opens in ten are that
 * question, and they used to arrive stacked underneath an invite form, a policy
 * selector, a banned list and an audit log — administration rendered at the same
 * weight as identity, most of it inert for the person reading it.
 *
 * **Manage room** is the second surface: everything that CHANGES the room,
 * behind one entry, shown only to someone who can change something. The swap is
 * the same vocabulary the activities stack already uses ("← Back to …"), so it
 * introduces no new interaction to learn.
 *
 * Reads `useMembers` (data-layer sorted highest-power first), so each role group
 * is already in the right order once partitioned.
 */
export function RoomInfoPanel({ roomId }: { roomId: string }) {
  const members = useMembers(roomId);
  const powerLevels = usePowerLevels(roomId);
  const room = useRoom(roomId);
  const pl = powerLevels.data;
  const ownLevel = pl?.ownLevel ?? 0;
  const myUserId = useMyUserId();
  // Every configured service principal (jam relay + design gateway), not just
  // the board one: each is a room member that must be kept out of the people
  // surfaces and gathered under Services instead. Read once here and threaded
  // down, so the count and the roster below can never partition it differently.
  const serviceIds = useServiceAccounts();
  const powers = roomPowersFor(pl, room.data);

  /**
   * Which surface is showing, TAGGED WITH THE ROOM. The manage console re-points
   * this panel at whichever room is selected without remounting it, so an
   * untagged flag would open the next room on the manage surface — a room the
   * viewer may have no power over at all. `powers.any` is re-checked on every
   * render for the same reason: a demotion that arrives while the surface is
   * open closes it.
   */
  const [nav, setNav] = useState<{ roomId: string; managing: boolean } | null>(null);
  const navigated = nav?.roomId === roomId;
  const managing = navigated && nav.managing && powers.any;

  return (
    // Plain in-flow content (like ManageSpace): the caller owns the chrome and
    // scroll — RoomView wraps this in an overlay/side aside with a header +
    // close, the manage console wraps it in ManageDetail (titled with the room
    // name).
    //
    // The key remounts on a surface change, which is what re-fires the enter
    // animation. `navigated` withholds it until the user has actually swapped
    // surfaces IN THIS ROOM: opening the panel, and landing in another room,
    // must not fade the roster in — the list is long and looked at often, and
    // motion there is noise rather than a state change.
    <div
      key={managing ? "manage" : "people"}
      className={`flex flex-col ${navigated ? "animate-in fade-in-0 duration-fast ease-out" : ""}`}
    >
      {managing ? (
        <RoomManageSurface
          roomId={roomId}
          room={room.data}
          pl={pl}
          powers={powers}
          onBack={() => {
            setNav({ roomId, managing: false });
          }}
        />
      ) : (
        <>
          {room.data && (
            <AboutSection
              room={room.data}
              canEdit={powers.settings}
              memberCount={sizeOf(members.isSuccess ? members.data : null, serviceIds)}
            />
          )}
          <PeopleSection
            roomId={roomId}
            pl={pl}
            isLoading={members.isLoading}
            isError={members.isError}
            members={members.data ?? []}
            ownLevel={ownLevel}
            myUserId={myUserId}
            serviceIds={serviceIds}
          />
          {powers.any && (
            <div className="border-t border-border px-3 py-3">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setNav({ roomId, managing: true });
                }}
              >
                Manage room
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * How many people are in the room, or null when the panel cannot say.
 *
 * The roster's own count, not the room summary's: the two can disagree, and a
 * panel that says "12 members" above eleven listed people is asking the reader
 * which number to believe.
 *
 * A roster that FILLED its page is not a count — `useMembers` reads one page of
 * `MEMBER_PAGE_LIMIT` and never asks for the next, so a room of six thousand
 * would be reported as "500 members". Unknown is the honest answer there, as it
 * is while the read is in flight or has failed; a size is a fact about the room,
 * and there is no defensible default for it.
 *
 * Service accounts are subtracted: they are members the homeserver counts, but
 * they are not people, and "3 members" over two humans and a relay is the panel
 * miscounting the room. The page-fill guard stays on the RAW length — whether
 * the fetch reached the next page is a fact about the request, unaffected by
 * which of the returned rows turn out to be services.
 */
function sizeOf(members: MemberDTO[] | null, serviceIds: ReadonlySet<string>): number | null {
  if (members === null || members.length >= MEMBER_PAGE_LIMIT) return null;
  return excludeServiceAccounts(members, serviceIds).length;
}

/**
 * What this room is: the description as prose, then the posture row.
 *
 * The empty state is an invitation to act only for someone who can accept it —
 * gated on the same power that unlocks the editor, so the invitation is never
 * one the panel can't honour.
 */
function AboutSection({
  room,
  canEdit,
  memberCount,
}: {
  room: RoomDetailDTO;
  canEdit: boolean;
  memberCount: number | null;
}) {
  const topic = room.topic ?? "";
  return (
    <section aria-label="About" className="flex flex-col gap-2 border-b border-border px-3 py-3">
      {topic === "" ? (
        <p className="text-sm italic text-fg-muted">
          {canEdit ? "Add a description so people know what this room is for." : "No description."}
        </p>
      ) : (
        // A topic can carry a URL or a long unbroken string; `break-words` keeps
        // it inside a panel this narrow instead of widening it.
        <p className="text-sm break-words whitespace-pre-wrap text-fg">{topic}</p>
      )}
      <PostureRow room={room} memberCount={memberCount} />
    </section>
  );
}

/**
 * Private / Public, or NOTHING for a join rule that is neither.
 *
 * "knock" and "restricted" are real rules with real consequences — you can ask
 * to be let in; anyone in the parent space can walk in — and calling either one
 * "Private" would tell the reader the room is invite-only when it isn't. This
 * row exists to answer "how should I behave here", so a chip that guesses is
 * worse than no chip: the same rule the invite policy follows when the stored
 * level is none of its options.
 */
function visibilityLabel(joinRule: RoomDetailDTO["joinRule"]): string | null {
  if (joinRule === "public") return "Public";
  if (joinRule === "invite") return "Private";
  return null;
}

/**
 * The room's whole posture in one row: who can get in, whether what is said here
 * is readable by the server, and how many people hear it. Three facts that
 * together tell a person how to behave in an org room, said at a glance instead
 * of in three paragraphs at three different weights.
 *
 * These are LABELS, not controls. Turning encryption on is an irreversible
 * administrative act and lives behind Manage room; stating that it is off is
 * just the truth about the room.
 */
function PostureRow({ room, memberCount }: { room: RoomDetailDTO; memberCount: number | null }) {
  const visibility = visibilityLabel(room.joinRule);
  const encrypted = room.encryption.kind === "e2ee";
  return (
    <ul aria-label="Room at a glance" className="flex flex-wrap items-center gap-1.5">
      {visibility !== null && (
        <li>
          <PostureChip>{visibility}</PostureChip>
        </li>
      )}
      <li>
        <PostureChip>
          {encrypted ? (
            <>
              <LockIcon aria-hidden /> End-to-end encrypted
            </>
          ) : (
            "Not encrypted"
          )}
        </PostureChip>
      </li>
      {memberCount !== null && (
        <li>
          <PostureChip>
            {memberCount === 1 ? "1 member" : `${String(memberCount)} members`}
          </PostureChip>
        </li>
      )}
    </ul>
  );
}

/**
 * One posture chip. Not the `Badge` primitive: that is the uppercase tag idiom
 * for room-list rows, and "END-TO-END ENCRYPTED" shouted in a panel about a room
 * you are already in reads as an alarm rather than a fact.
 */
function PostureChip({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-xs text-fg-muted">
      {children}
    </span>
  );
}

/** True when `member` matches an already-lowercased, trimmed needle. */
function matchesPerson(member: MemberDTO, needle: string): boolean {
  return (
    member.displayName.toLowerCase().includes(needle) ||
    member.userId.toLowerCase().includes(needle)
  );
}

/**
 * Who is in this room — the panel's centre of gravity, so it keeps the roster
 * exactly as it was (role sections, the Services section, the per-member
 * moderation menu) and adds only what serves reading it: an invite affordance
 * at the section head, and a filter once the list outgrows a glance.
 */
function PeopleSection({
  roomId,
  pl,
  isLoading,
  isError,
  members,
  ownLevel,
  myUserId,
  serviceIds,
}: {
  roomId: string;
  pl: PowerLevelsDTO | undefined;
  isLoading: boolean;
  isError: boolean;
  members: MemberDTO[];
  ownLevel: number;
  myUserId: string | null;
  serviceIds: ReadonlySet<string>;
}) {
  /**
   * The filter text, TAGGED WITH THE ROOM for the same reason the surface is:
   * the panel is re-pointed across rooms without remounting, and a filter typed
   * for one room would silently hide most of the next one's roster.
   */
  const [rawFilter, setFilter] = useState<{ roomId: string; text: string } | null>(null);
  const filter = rawFilter?.roomId === roomId ? rawFilter.text : "";
  const needle = filter.trim().toLowerCase();
  const shown = needle === "" ? members : members.filter((m) => matchesPerson(m, needle));

  return (
    <section aria-label="People" className="flex flex-col pb-1">
      {/* KEYED BY ROOM. The manage console reuses this panel across selections,
          so without a key React keeps the same instance and the invite field
          would carry half-typed ids, another room's per-id failures and a
          pending "Inviting…" into the room the user just switched to. */}
      <PeopleHeader key={roomId} roomId={roomId} pl={pl} />
      {/* Also whenever a filter is TYPED, whatever the roster has shrunk to
          since: withdrawing the control while its text still narrows the list
          leaves a partial roster and nothing on screen to explain or undo it. */}
      {(members.length > FILTER_THRESHOLD || filter !== "") && (
        <div className="flex flex-col gap-1 px-3 pt-2 pb-1">
          <Input
            type="search"
            value={filter}
            onChange={(e) => {
              setFilter({ roomId, text: e.target.value });
            }}
            placeholder="Filter people"
            aria-label="Filter people"
            className="text-sm"
          />
          {/* The roster is ONE page (`useMembers` never asks for the next), so in
              a room past the cap the filter can only search what is here — and
              "no one matches" would be a claim about people it has never seen.
              The bound is stated instead of the claim being quietly wrong. */}
          {members.length >= MEMBER_PAGE_LIMIT && (
            <p className="text-xs text-fg-muted">
              Showing the first {MEMBER_PAGE_LIMIT} people; the filter searches those.
            </p>
          )}
        </div>
      )}
      <Roster
        isLoading={isLoading}
        isError={isError}
        members={members}
        shown={shown}
        filtering={needle !== ""}
        roomId={roomId}
        ownLevel={ownLevel}
        myUserId={myUserId}
        serviceIds={serviceIds}
      />
    </section>
  );
}

/**
 * The People heading and, for anyone the room would let invite, the affordance
 * that reveals the invite field INLINE beneath it.
 *
 * Gated on meeting the room's invite level, which the homeserver enforces: a
 * control that always fails reads as broken, so it isn't shown "disabled with an
 * explanation" — it isn't shown.
 */
function PeopleHeader({ roomId, pl }: { roomId: string; pl: PowerLevelsDTO | undefined }) {
  const [open, setOpen] = useState(false);
  const mayInvite = pl !== undefined && canInvite(pl);

  return (
    <>
      <div className="flex items-center justify-between gap-2 px-3 pt-3">
        <h3 className="text-xs font-medium uppercase tracking-wide text-fg-muted">People</h3>
        {mayInvite && (
          <Button
            variant="secondary"
            size="sm"
            aria-expanded={open}
            onClick={() => {
              setOpen((v) => !v);
            }}
          >
            Invite people
          </Button>
        )}
      </div>
      {mayInvite && open && (
        // The wrapper takes its full height the moment it renders and the form
        // inside animates transform + opacity only, so the roster settles ONCE,
        // on the click. Animating the height instead would drag every row below
        // it for the length of the transition.
        <div className="px-3 pt-2">
          <div className="animate-in fade-in-0 slide-in-from-top-1 duration-fast ease-out">
            <InviteForm roomId={roomId} />
          </div>
        </div>
      )}
    </>
  );
}

/** One id's fate from a batch invite. Per id, because a batch has no one outcome. */
interface InviteOutcome {
  userId: string;
  ok: boolean;
  /** The layer's message for a refusal — already user-facing prose. */
  message?: string;
}

/** A refusal's user-facing text; anything unrecognized still says something. */
function messageFor(error: unknown): string {
  return error instanceof Error ? error.message : "Couldn't invite this user.";
}

/**
 * Invite one or more user ids (the comma/space-separated form the create-room
 * field already accepts, via the shared `parseInviteList`).
 *
 * Outcomes are reported INLINE, one line per id, rather than through
 * `pushToast`: a batch has a different answer for each id — already in the room,
 * no such user, refused — and a stack of toasts would drift away from the field
 * still holding the ids they refer to. `ManageSpaceMembers` reports its
 * single-invite failure inline for the same reason; this is that, per id.
 */
function InviteForm({ roomId }: { roomId: string }) {
  const invite = useInviteUser(roomId);
  const [raw, setRaw] = useState("");
  const [outcomes, setOutcomes] = useState<InviteOutcome[]>([]);
  const [sending, setSending] = useState(false);
  const slot = useRef<HTMLDivElement>(null);
  // Deduplicated: a pasted list repeating an id would invite it twice, and the
  // second attempt comes back "already invited" — one id reported as both a
  // success and a failure. (It would also give the outcome list duplicate keys.)
  const ids = [...new Set(parseInviteList(raw))];

  // The reveal exists to be typed into, and the click that opened it is already
  // the user asking for the field — so focus follows the reveal rather than
  // costing a second click. Reached through the wrapper, as `RoomMessageSearch`
  // does: the `Input` primitive takes no ref, and giving one primitive a ref for
  // one caller is how primitives drift.
  useEffect(() => {
    slot.current?.querySelector("input")?.focus();
  }, []);

  const send = async (targets: string[]): Promise<void> => {
    setSending(true);
    setOutcomes([]);
    const results: InviteOutcome[] = [];
    // SEQUENTIAL. A pasted list fired at once is what a homeserver rate-limits,
    // and an M_LIMIT_EXCEEDED would then be reported as that invitee's own
    // failure. Each id is caught on its own so one refusal never cancels the rest.
    for (const userId of targets) {
      try {
        await invite.mutateAsync(userId);
        results.push({ userId, ok: true });
      } catch (error) {
        results.push({ userId, ok: false, message: messageFor(error) });
      }
    }
    setSending(false);
    setOutcomes(results);
    // The ones that failed stay in the field, so a retry (or a typo fix) is one
    // edit rather than a re-type; a clean run empties it.
    setRaw(
      results
        .filter((r) => !r.ok)
        .map((r) => r.userId)
        .join(", "),
    );
  };

  return (
    <div ref={slot} className="flex flex-col gap-2">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (ids.length === 0 || sending) return;
          void send(ids);
        }}
      >
        <PeoplePicker
          multiple
          value={raw}
          onChange={setRaw}
          // Locked while the batch runs, because `send` rewrites this field with
          // whatever failed. Left editable, anything typed during the round trip
          // would be silently discarded the moment the last invite returned.
          disabled={sending}
          placeholder="Invite by name or @user:server"
          ariaLabel="Invite by user id"
          // `min-w-0` is what lets it shrink: an input's intrinsic width is
          // about twenty characters, which alongside the button is wider than
          // this 256px panel — and the overflow scrolls the whole panel
          // sideways rather than just this row.
          className="min-w-0 flex-1"
          inputClassName="text-sm"
        />
        <Button type="submit" size="sm" className="shrink-0" disabled={ids.length === 0 || sending}>
          {sending ? "Inviting…" : "Invite"}
        </Button>
      </form>
      {outcomes.length > 0 && (
        <ul aria-label="Invite results" className="flex flex-col gap-0.5">
          {outcomes.map((outcome) => (
            <li key={outcome.userId}>
              {outcome.ok ? (
                <p className="text-xs break-words text-fg-muted">Invited {outcome.userId}</p>
              ) : (
                <InlineError>
                  {/* A user id is one long unbroken token, and a panel this
                      narrow would scroll sideways rather than wrap it. */}
                  <span className="break-words">
                    {outcome.userId} — {outcome.message}
                  </span>
                </InlineError>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * The member list itself: role sections, then the configured services.
 *
 * `shown` is the filtered view and `members` the whole room — the empty state
 * has to tell "nobody is here" apart from "nobody matches what you typed", and
 * only the unfiltered list can answer the first.
 */
function Roster({
  isLoading,
  isError,
  members,
  shown,
  filtering,
  roomId,
  ownLevel,
  myUserId,
  serviceIds,
}: {
  isLoading: boolean;
  isError: boolean;
  members: MemberDTO[];
  shown: MemberDTO[];
  filtering: boolean;
  roomId: string;
  ownLevel: number;
  myUserId: string | null;
  serviceIds: ReadonlySet<string>;
}) {
  // A service account is a real member — it can read the room, and hiding it
  // would say otherwise — but it is NOT a person, and listing it among people
  // is exactly as confusing as it sounds. Each configured service present in the
  // room gets its own section, named for what it is, with the explanation in as
  // many words and the same manage menu (Remove) the roster rows carry.
  const people = excludeServiceAccounts(shown, serviceIds);
  const services = selectServiceAccounts(shown, serviceIds);
  return (
    <AsyncStates
      isLoading={isLoading}
      isError={isError}
      isEmpty={members.length === 0}
      loadingLabel="Loading members…"
      errorLabel="Couldn't load members"
      emptyLabel="No members."
      className="px-3 py-2 text-sm"
    >
      {filtering && shown.length === 0 ? (
        <p className="px-3 py-2 text-sm text-fg-muted">No one here matches that.</p>
      ) : (
        <>
          {ROLE_SECTIONS.map(({ role, heading }) => {
            const group = people.filter((m) => m.role === role);
            if (group.length === 0) return null;
            return (
              <section key={role} aria-label={heading}>
                <h4 className="px-3 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-fg-muted">
                  {heading} · {group.length}
                </h4>
                <ul>
                  {group.map((member) => (
                    <li key={member.userId} className="flex items-center gap-2 px-3 py-1.5">
                      <MemberRow
                        member={member}
                        roomId={roomId}
                        // The filter is presentational: it narrows what is
                        // listed and touches nothing about who may act on whom.
                        moderatable={canModerate(ownLevel, member, myUserId)}
                        ownLevel={ownLevel}
                      />
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
          {services.length > 0 && (
            <section aria-label="Services">
              <h4 className="px-3 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-fg-muted">
                Services · {services.length}
              </h4>
              <ul>
                {services.map((member) => (
                  <li key={member.userId} className="px-3 py-1.5">
                    <div className="flex items-center gap-2">
                      {/* Same MemberRow as the people rows, so `moderatable`
                          gives it the same Remove affordance — a service is
                          taken out of a room exactly the way a member is. */}
                      <MemberRow
                        member={member}
                        roomId={roomId}
                        moderatable={canModerate(ownLevel, member, myUserId)}
                        ownLevel={ownLevel}
                      />
                    </div>
                    {/* Deliberately generic across service kinds (jam relay,
                        design gateway): the panel doesn't need to say which
                        service this is, only that it is one and not a person. */}
                    <p className="pl-8 pt-0.5 text-xs text-fg-muted">
                      Automated service account with access to this room&rsquo;s state — not a
                      person.
                    </p>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </AsyncStates>
  );
}
