import { Suspense, lazy, useState } from "react";
import { useLogout, useSession } from "../hooks/auth/useSession";
import { useSetProfileAvatar } from "../hooks/auth/useProfile";
import { useRecoveryKeySetup } from "../hooks/encryption/useRecoveryKeySetup";
import { useIsServerAdmin } from "../hooks/admin/useServerAdmin";
import { useDms } from "../hooks/rooms/useDms";
import { useRooms } from "../hooks/rooms/useRooms";
import { useSpaces } from "../hooks/spaces/useSpaces";
import { useDataLayer } from "../data/data-layer-context";
import { isTauri } from "../data/tauri/is-tauri";
import { canManageRoom } from "../lib/rbac";
import { filterByName } from "../lib/format";
import { useRuntimeConfig } from "../lib/config-context";
import { AccountMenu } from "./AccountMenu";
import { RecoveryKeyEntryDialog } from "./encryption/RecoveryKeyEntryDialog";
import { ResetEncryptionDialog } from "./encryption/ResetEncryptionDialog";
import { Button } from "./primitives/Button";
import { Dialog } from "./primitives/Dialog";
import { Input } from "./primitives/Input";
import { ActivityIcon, SearchIcon } from "./primitives/icons";
import { ChannelsNav } from "./rooms/ChannelsNav";
import { ConversationSection } from "./rooms/ConversationSection";
import { DmList } from "./rooms/DmList";
import { GlobalSearch } from "./rooms/GlobalSearch";
import { InvitesList } from "./rooms/InvitesList";
import { NewDmForm } from "./rooms/NewDmForm";
import { SpaceActionsMenu } from "./rooms/SpaceActionsMenu";
import { SpaceAddPanel } from "./rooms/SpaceAddPanel";
import { ManageConsole } from "./rooms/ManageConsole";
import { RoomPane } from "./rooms/RoomPane";
import { ActivityHub } from "./activity/ActivityHub";
import { SpaceBreadcrumb } from "./rooms/SpaceBreadcrumb";
import { SpaceDiscoverSubspaces } from "./rooms/SpaceDiscoverSubspaces";
import { SpaceRail, type SpaceSelection } from "./rooms/SpaceRail";
import { SpaceQuickActions } from "./rooms/SpaceQuickActions";
import { SpaceRoomsList } from "./rooms/SpaceRoomsList";
import { SpaceSubspacesList } from "./rooms/SpaceSubspacesList";
import { SpaceSuggestedRooms } from "./rooms/SpaceSuggestedRooms";

// Both dialogs open only on user action, and both statically reach the zxcvbn
// password-strength dictionaries (~840 kB gzip, via PassphraseField) — far too
// heavy for the startup path. Split them into their own chunk so the dictionaries
// are fetched the first time a passphrase surface is shown, not on every cold
// start (enforced by scripts/startup-bundle.mjs).
const SettingsDialog = lazy(async () => ({
  default: (await import("./SettingsDialog")).SettingsDialog,
}));
const PassphraseSetupDialog = lazy(async () => ({
  default: (await import("./encryption/PassphraseSetupDialog")).PassphraseSetupDialog,
}));

/**
 * Blocking placeholder shown while the passphrase-setup chunk (which carries the
 * heavy zxcvbn dictionaries) downloads on first run. Mirrors the Dialog backdrop so
 * the surface stays visually blocked — the app behind it is covered, not clickable —
 * and the user sees progress instead of a blank frame. The real focus trap and scroll
 * lock arrive with the Dialog a beat later; this only has to bridge the fetch.
 */
function PassphraseSetupLoading() {
  return (
    <div className="fixed inset-0 z-50 flex items-stretch justify-center bg-black/32 sm:items-center sm:p-4">
      <div
        role="status"
        aria-live="polite"
        className="flex w-full flex-col items-center justify-center gap-2 bg-surface p-8 text-sm text-fg-muted shadow-overlay sm:max-w-md sm:rounded-lg sm:border sm:border-border"
      >
        Preparing your recovery passphrase…
      </div>
    </div>
  );
}

/**
 * Chat shell: a far-left space rail, then the conversation rail, then the open
 * conversation. The space rail picks Home or a space (and carries the Add-space
 * affordance); Home shows one unified conversation list — Direct messages and
 * Rooms as titled sections at the same time, each with its own "+" beside the
 * noun it creates and a single filter box across both — while a selected space
 * scopes the rail to that space's rooms. The account surface is anchored at the
 * bottom (avatar + identity + a `⋯` menu).
 *
 * Responsive: side-by-side on desktop (md+); a single pane on mobile — the list
 * pane (space rail + conversation rail) fills the screen until a conversation is
 * opened, which swaps to the room (with its own "← Back").
 */
export function Shell() {
  const config = useRuntimeConfig();
  const dataLayer = useDataLayer();
  const session = useSession();
  const logout = useLogout();
  const setProfileAvatar = useSetProfileAvatar();
  // First-run E2EE setup: when this device needs bootstrap, surface the blocking
  // "Create a recovery passphrase" dialog. signOutBlocked gates sign-out while the
  // bootstrap runs and while the escrow is on screen.
  const recoveryKeySetup = useRecoveryKeySetup();
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  // The Activity hub (Forgejo + future workspace activities) opens in the main
  // pane, taking over from the conversation. Mutually exclusive with an open room.
  const [openActivity, setOpenActivity] = useState(false);
  // A pending scroll-to-event for the selected room, set when a global-search
  // hit is opened and cleared once RoomView scrolls to it (or on any other nav).
  const [jump, setJump] = useState<{ roomId: string; eventId: string } | null>(null);
  // The space navigation path: [] is Home, one entry is a top-level space, and
  // deeper entries are sub-spaces drilled into. The last entry is the open space.
  const [spacePath, setSpacePath] = useState<SpaceSelection[]>([]);
  const space = spacePath.at(-1) ?? null;
  const [filter, setFilter] = useState("");
  // Home's Direct messages section folds away independently. Filtering
  // force-expands it (below) so matches stay visible regardless. (The Channels
  // sections own their own collapse state inside `ChannelsNav`.)
  const [dmsCollapsed, setDmsCollapsed] = useState(false);
  // Which "add" modal Shell owns: a DM or a space — split by object so the DM
  // header and space rail each own their affordance. Channel add lives in
  // `ChannelsNav` (its own quick-add dialog, per category / catch-all).
  const [adding, setAdding] = useState<null | "dm" | "space">(null);
  const [showSearch, setShowSearch] = useState(false);
  // The consolidated Settings surface (account menu → Settings): profile, devices, and
  // encryption in one place — the always-visible home the scattered ⋯ items lacked.
  const [showSettings, setShowSettings] = useState(false);
  // "chat" is the normal app; "manage" swaps to the admin/IT console.
  const [mode, setMode] = useState<"chat" | "manage">("chat");
  // Home renders Direct messages + Rooms together; read both so the shared filter
  // box can fall back to one "nothing matches" state instead of two.
  const dms = useDms();
  const rooms = useRooms({ isDm: false });
  const spaces = useSpaces();
  const isServerAdmin = useIsServerAdmin();
  // The manage console is offered to users who administer something — at least
  // one room/space where they're a moderator/admin, OR a homeserver server-admin
  // (who gets the Users / All-rooms sections even with no personally-managed
  // room/space; without this a server admin who joins nothing can't reach it).
  const canManageAnything =
    isServerAdmin.data === true ||
    (rooms.data?.items ?? []).some(canManageRoom) ||
    (spaces.data?.items ?? []).some((s) => s.canManage);
  const filtering = filter.trim().length > 0;
  const filteredDms = filterByName(dms.data?.items ?? [], filter);
  const filteredRooms = filterByName(rooms.data?.items ?? [], filter);
  // macOS desktop only: the Tauri window uses an overlay titlebar (titleBarStyle:
  // Overlay + hiddenTitle in tauri.macos.conf.json), so the native traffic lights
  // float over the app's top-left and there is no title bar to grab. The rail
  // clears the lights and a drag strip stands in for the title bar. Web and
  // other platforms keep native chrome and render exactly as before.
  const tauriMacOverlay = isTauri() && /mac os x/i.test(navigator.userAgent);
  // A filter that matches neither section collapses to a single empty state.
  const noFilterMatches = filtering && filteredDms.length === 0 && filteredRooms.length === 0;

  if (session.data === null || session.data === undefined) return null;

  if (mode === "manage") {
    return (
      <ManageConsole
        onExit={() => {
          setMode("chat");
        }}
      />
    );
  }

  function switchSpace(next: SpaceSelection | null): void {
    // A rail pick / leave / landing resets the path to a fresh top-level context.
    setSpacePath(next === null ? [] : [next]);
    setFilter("");
    setAdding(null);
    setOpenActivity(false);
  }
  function enterSubSpace(sub: SpaceSelection): void {
    setSpacePath((path) => [...path, sub]);
    setFilter("");
    setAdding(null);
  }
  function navigateSpacePath(index: number): void {
    setSpacePath((path) => path.slice(0, index + 1));
    setFilter("");
  }
  function openRoom(roomId: string): void {
    setSelectedRoomId(roomId);
    setOpenActivity(false);
    setAdding(null);
    // Plain navigation cancels any pending search jump (it belonged to a hit).
    setJump(null);
  }
  function openRoomAtEvent(roomId: string, eventId: string): void {
    setSelectedRoomId(roomId);
    setOpenActivity(false);
    setAdding(null);
    setShowSearch(false);
    setJump({ roomId, eventId });
  }
  function openActivityHub(): void {
    setOpenActivity(true);
    setSelectedRoomId(null);
    setAdding(null);
    setJump(null);
  }
  async function openSpaceAndLandingRoom(next: SpaceSelection): Promise<void> {
    switchSpace(next);
    setSelectedRoomId(null);
    try {
      const rooms = await dataLayer.getSpaceRooms(next.id);
      const landing =
        rooms.find((room) => !room.isSpace && room.suggested) ??
        rooms.find((room) => !room.isSpace);
      if (landing === undefined) return;
      if (!landing.joined) {
        await dataLayer.joinRoom(landing.id);
      }
      openRoom(landing.id);
    } catch {
      // Best effort: accepting the space invite should still land in the space
      // even if the hierarchy endpoint or restricted child join lags/fails.
    }
  }

  // Home (`space === null`) shows the Direct messages + Rooms sections together;
  // a selected space scopes the rail to that space's rooms.

  return (
    <div className="flex h-full min-h-0">
      {/* List pane = space rail + conversation rail; on mobile it fills the screen
          until a room is open, then yields to the room. */}
      <div
        className={`${
          selectedRoomId === null && !openActivity ? "flex" : "hidden md:flex"
        } h-full min-h-0 w-full md:w-auto ${tauriMacOverlay ? "relative" : ""}`}
      >
        {tauriMacOverlay && (
          // Window drag strip for the macOS overlay titlebar (mac-only; never
          // rendered on web/Windows/Linux). Sits over the space rail's top —
          // padded clear of the inset traffic lights below — and continues the
          // rail's background into the title-bar area. The conversation header
          // floats above it (z-50) as its own drag region, so no interactive
          // chrome is covered. Double-click maximize is built into Tauri's
          // data-tauri-drag-region handling, so no JS handler is needed.
          <div
            data-tauri-drag-region
            aria-hidden="true"
            className="absolute inset-x-0 top-0 z-40 h-10 bg-surface-muted/40"
          />
        )}
        {/* Under the overlay titlebar the rail column drops 40px (pt-10) so its
            buttons clear the inset traffic lights; `contents` keeps the wrapper
            layout-transparent everywhere else. */}
        <div className={tauriMacOverlay ? "flex pt-10" : "contents"}>
          <SpaceRail
            selectedSpaceId={space?.id ?? null}
            onSelect={switchSpace}
            onAddSpace={() => {
              setAdding("space");
            }}
          />
        </div>
        <nav
          aria-label="Conversations"
          className="flex h-full min-w-0 flex-1 flex-col border-r border-border bg-surface md:w-80 md:flex-none"
        >
          {/* Under the macOS overlay titlebar the header rises above the drag
              strip and is itself a drag region ("deep": empty areas drag the
              window, buttons/inputs stay interactive per Tauri's drag rules). */}
          <header
            {...(tauriMacOverlay ? { "data-tauri-drag-region": "deep" } : {})}
            className={`shrink-0 space-y-2.5 border-b border-border px-3 py-3 ${tauriMacOverlay ? "relative z-50" : ""}`}
          >
            {/* Title row: app name (Home) or space breadcrumb, with global search
                (always) and — in a space — the space menu. The add affordances
                live in their section headers, not here, so this row stays simple. */}
            <div className="flex items-center gap-1.5">
              {space !== null ? (
                <div className="min-w-0 flex-1">
                  <SpaceBreadcrumb path={spacePath} onNavigate={navigateSpacePath} />
                </div>
              ) : (
                <span className="min-w-0 flex-1 truncate px-1 text-sm font-semibold tracking-tight">
                  {config.branding.appName}
                </span>
              )}
              <Button
                variant="secondary"
                size="sm"
                aria-label="Search all messages"
                aria-haspopup="dialog"
                onClick={() => {
                  setShowSearch(true);
                }}
              >
                <SearchIcon />
              </Button>
              {space !== null && (
                <SpaceActionsMenu
                  spaceId={space.id}
                  onLeft={() => {
                    switchSpace(null);
                  }}
                />
              )}
            </div>

            {/* One filter box across both Home sections (or the space's rooms). */}
            <Input
              type="search"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
              }}
              placeholder={space === null ? "Filter conversations…" : "Filter rooms…"}
              aria-label={space === null ? "Filter conversations" : "Filter rooms"}
              className="text-sm"
            />
          </header>

          {/* Scrollable conversation/space content, between the fixed header and
              the pinned account chip. Add (create/join) flows open in a modal
              Dialog, so nothing here can push the list or account chip off-screen. */}
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
            {space !== null ? (
              <>
                {/* Nested spaces: drill in (pushes onto the breadcrumb). */}
                <SpaceSubspacesList spaceId={space.id} onOpen={enterSubSpace} filter={filter} />
                {/* Discoverable sub-spaces — join, then drill in. */}
                <SpaceDiscoverSubspaces
                  spaceId={space.id}
                  onJoined={enterSubSpace}
                  filter={filter}
                />
                <SpaceRoomsList spaceId={space.id} onSelect={openRoom} filter={filter} />
                {/* Suggested / not-yet-joined rooms — the inprocessing steer. */}
                <SpaceSuggestedRooms spaceId={space.id} onJoined={openRoom} filter={filter} />
                {/* Add channel / invite people, for whoever runs the space. */}
                <SpaceQuickActions
                  spaceId={space.id}
                  spaceName={space.name}
                  onChannelCreated={openRoom}
                />
              </>
            ) : (
              <>
                {/* Activity: the Buzz-style hub above the chats — hosts Forgejo
                    (git) and future workspace activities in the main pane. */}
                <button
                  type="button"
                  onClick={openActivityHub}
                  aria-current={openActivity ? "page" : undefined}
                  className={`flex items-center gap-2 rounded-md px-2 py-2 text-sm font-medium transition-colors ${
                    openActivity
                      ? "bg-surface-muted text-fg"
                      : "text-fg-muted hover:bg-surface-muted/60 hover:text-fg"
                  }`}
                >
                  <ActivityIcon />
                  <span>Activity</span>
                </button>
                {/* Pending invites sit above both sections — an action queue, not
                    a conversation category. Renders nothing when there are none. */}
                <InvitesList
                  onAccepted={(room, isSpace) => {
                    // A space has no timeline — select it in the rail instead of
                    // opening it as a RoomView. Then best-effort open its
                    // suggested landing room, which is the actual chat surface.
                    if (isSpace) void openSpaceAndLandingRoom({ id: room.id, name: room.name });
                    else openRoom(room.id);
                  }}
                />
                {noFilterMatches ? (
                  <p className="px-1 py-6 text-center text-sm text-fg-muted">
                    No conversations match your filter.
                  </p>
                ) : (
                  <>
                    {/* While filtering, a section with no matches is hidden (the
                        combined empty state above covers the all-empty case). */}
                    {(!filtering || filteredDms.length > 0) && (
                      <ConversationSection
                        title="Direct messages"
                        actionLabel="Start direct message"
                        onAction={() => {
                          setAdding("dm");
                        }}
                        collapsed={dmsCollapsed && !filtering}
                        onToggleCollapse={() => {
                          setDmsCollapsed((c) => !c);
                        }}
                      >
                        <DmList onSelect={openRoom} filter={filter} />
                      </ConversationSection>
                    )}
                    <ChannelsNav
                      onSelect={openRoom}
                      filter={filter}
                      selectedRoomId={selectedRoomId}
                    />
                  </>
                )}
              </>
            )}
          </div>

          {/* Account, anchored to the bottom of the rail: avatar + identity, with
              Change image / Manage console / Sign out folded into one ⋯ menu. */}
          <AccountMenu
            displayName={session.data.displayName}
            userId={session.data.userId}
            {...(session.data.avatarMxc !== undefined ? { avatarMxc: session.data.avatarMxc } : {})}
            uploading={setProfileAvatar.isPending}
            {...(setProfileAvatar.isError ? { uploadError: setProfileAvatar.error.message } : {})}
            canManageAnything={canManageAnything}
            signingOut={logout.isPending}
            signOutDisabled={recoveryKeySetup.signOutBlocked}
            offerEncryptionSetup={recoveryKeySetup.offerSetup}
            onSetUpEncryption={recoveryKeySetup.retry}
            offerEncryptionRestore={recoveryKeySetup.offerRestore}
            onRestoreEncryption={recoveryKeySetup.openRestore}
            onPickAvatar={(file) => {
              setProfileAvatar.mutate(file);
            }}
            onManage={() => {
              setMode("manage");
            }}
            onOpenSettings={() => {
              setShowSettings(true);
            }}
            onSignOut={() => {
              logout.mutate();
            }}
          />
        </nav>
      </div>

      <main
        className={`${
          selectedRoomId === null && !openActivity ? "hidden md:flex" : "flex"
        } min-h-0 min-w-0 flex-1 flex-col`}
      >
        {openActivity ? (
          <ActivityHub
            onBack={() => {
              setOpenActivity(false);
            }}
          />
        ) : selectedRoomId === null ? (
          <div className="flex h-full items-center justify-center p-8 text-center text-sm text-fg-muted">
            Select a conversation to start chatting.
          </div>
        ) : (
          <RoomPane
            roomId={selectedRoomId}
            onBack={() => {
              setSelectedRoomId(null);
            }}
            onOpenSpace={(s) => {
              switchSpace(s);
              setSelectedRoomId(null);
            }}
            {...(jump?.roomId === selectedRoomId ? { jumpToEventId: jump.eventId } : {})}
            onJumped={() => {
              setJump(null);
            }}
          />
        )}
      </main>

      {/* Create / join opens in a focused modal (full-screen sheet on mobile)
          rather than cramping the ~320px rail. Each object type gets its own
          add-surface (DM header, room header, space rail), so the modal carries
          one job: a DM, a room (Create / Join), or a space (Create / Join).
          Success → openRoom / switchSpace closes it. */}
      <Dialog
        open={adding !== null}
        onClose={() => {
          setAdding(null);
        }}
        title={adding === "dm" ? "Start a direct message" : "Add space"}
      >
        {adding === "dm" && <NewDmForm onCreated={openRoom} />}
        {adding === "space" && (
          <SpaceAddPanel
            onSpaceCreated={(s) => {
              switchSpace({ id: s.id, name: s.name });
            }}
            onSpaceJoined={(s) => {
              switchSpace(s);
            }}
          />
        )}
      </Dialog>

      {/* Cross-room message search. Picking a hit opens its room. */}
      <Dialog
        open={showSearch}
        onClose={() => {
          setShowSearch(false);
        }}
        title="Search messages"
      >
        <GlobalSearch
          onSelect={(roomId, eventId) => {
            openRoomAtEvent(roomId, eventId);
          }}
        />
      </Dialog>

      {/* Own devices: every session on the account with its verification state —
          the honesty surface for E2EE's send-to-all default (M5 slice 6). */}
      {showSettings && (
        <Suspense fallback={null}>
          <SettingsDialog
            open
            onClose={() => {
              setShowSettings(false);
            }}
          />
        </Suspense>
      )}
      {/* First-run E2EE: the blocking "Create a recovery passphrase" surface. The
          user chooses + confirms a passphrase; the base58 escrow it derives is
          tucked behind an "Advanced" disclosure. */}
      {recoveryKeySetup.showSetup && (
        <Suspense fallback={<PassphraseSetupLoading />}>
          <PassphraseSetupDialog
            userInputs={[session.data.userId]}
            onSubmit={recoveryKeySetup.setup}
            submitting={recoveryKeySetup.submittingSetup}
            errorKind={recoveryKeySetup.setupErrorKind}
            succeeded={recoveryKeySetup.setupSucceeded}
            recoveryKey={recoveryKeySetup.setupRecoveryKey}
            onDone={recoveryKeySetup.acknowledgeSetup}
            onDismiss={recoveryKeySetup.dismissSetup}
          />
        </Suspense>
      )}

      {/* New device: prompt to restore encrypted history from the recovery code. */}
      {recoveryKeySetup.showRestore && (
        <RecoveryKeyEntryDialog
          onRestore={recoveryKeySetup.restore}
          restoring={recoveryKeySetup.restoring}
          errorKind={recoveryKeySetup.restoreErrorKind}
          onDismiss={recoveryKeySetup.dismissRestore}
          onLostCode={recoveryKeySetup.openReset}
          canReset={recoveryKeySetup.canReset}
        />
      )}

      {/* Lost-code reset surface — currently INERT (showReset is always false;
          reset is refused as Unsupported). Kept wired for a future
          pre-authenticated reset flow. See useRecoveryKeySetup.canReset. */}
      {recoveryKeySetup.showReset && (
        <ResetEncryptionDialog
          onReset={recoveryKeySetup.reset}
          resetting={recoveryKeySetup.resetting}
          errorKind={recoveryKeySetup.resetErrorKind}
          onCancel={recoveryKeySetup.cancelReset}
        />
      )}
    </div>
  );
}
