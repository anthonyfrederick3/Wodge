# Implementation Inventory

**Status: SUPERSEDED (2026-07-02).** Do not trust the names/paths below as
current — this was a **pre-implementation plan** (2026-06-25) and the codebase
diverged from it substantially during the build. It is kept only as a historical
planning artifact.

> ⚠️ **Known divergences (examples, not exhaustive):** the Tauri layer
> (`src/data/tauri/*`), sliding-sync, web-push, and `search-index.ts` were never
> built (web uses `MemoryStore` + classic sync + a memory-only
> `encrypted-search-index.ts`, IL-4); `data-layer.ts` → `select-data-layer.ts`;
> the `to*DTO` adapter names → `roomToDto`/`spaceToDto`/etc.; and most component
> names shifted (`AppShell`/`RoomList`/`MemberList`/`PermissionMatrix` → `Shell`,
> `ConversationRail`, `RoomView`, `ManageServerUsers`, `ManageAllMembers`, …).
> The 2026-07-02 audit flagged this drift.

**Living sources of truth instead** (typed / executable / can't drift):

- **The data-layer interface:** `shared-types/data-layer.ts` + the DTOs under
  `shared-types/` — the actual, typed contract.
- **Contract behavior:** the executable suite in `src/data/__contract__/` (kept
  honest across `WebDataLayer` + `InMemoryDataLayer` on every run).
- **Status / what's built:** `docs/ROADMAP.md` (canonical tracker).
- **Everything else:** the code — strictly typed and navigable.

A hand-maintained mirror of a typed, contract-tested interface will always drift
(this proves it), so it is not being reconciled line-by-line. Retire fully
(delete) whenever the inbound doc links are cleaned up.

---

<sub>Original pre-implementation plan follows, preserved verbatim.</sub>

This document lists expected files and public functions/exports for the Matrix client implementation. It is an interface and coordination map, not a source-code template.

Private helpers are intentionally omitted unless they are important contract boundaries. If implementation reveals a better name or split, update this inventory with the code change.

## Rules

- List public exports, hook names, data-layer methods, Rust command names, event names, and test suites.
- Do not include function bodies or pseudocode.
- Keep names aligned with the design spec and contract tests.
- Prefer adding a missing expected export here over discovering mismatched names late in implementation.

---

## Shared Type Contract

| File                                  | Expected exports                                                                                                                             |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared-types/data-layer.ts`          | `MatrixDataLayer`, `Capabilities`, `Unsubscribe`                                                                                             |
| `shared-types/events.ts`              | `DataLayerEvent`, event-specific DTO types if split out                                                                                      |
| `shared-types/dtos/auth.ts`           | `ServerInfoDTO`, `SessionDTO`, `SsoFlowDTO`                                                                                                  |
| `shared-types/dtos/rooms.ts`          | `RoomDTO`, `RoomDetailDTO`, `RoomFilter`                                                                                                     |
| `shared-types/dtos/spaces.ts`         | `SpaceDTO`, `SpaceTreeDTO`                                                                                                                   |
| `shared-types/dtos/timeline.ts`       | `TimelineDTO`, `EventDTO`, `MessageContentDTO`, `SendContentDTO`, `ReactionDTO`                                                              |
| `shared-types/dtos/search.ts`         | `SearchQueryDTO`, `SearchScope`, `SortOrder`, `SearchHitDTO`                                                                                 |
| `shared-types/dtos/admin.ts`          | `MemberDTO`, `PowerLevelsDTO`                                                                                                                |
| `shared-types/audit.ts`               | `AuditEntryDTO`, `AuditConfig`, audit action/result types (canonical audit schema; lives at top level of `shared-types/`, not under `dtos/`) |
| `shared-types/dtos/errors.ts`         | `AppError`, `AppErrorCode`                                                                                                                   |
| `shared-types/dtos/push.ts`           | `PlatformDTO`                                                                                                                                |
| `shared-types/dtos/page.ts`           | `Page<T>`                                                                                                                                    |
| `shared-types/search/query-parser.ts` | `parseSearchQuery`, search AST types                                                                                                         |

## MatrixDataLayer Methods

These methods exist on both `TauriDataLayer` and `WebDataLayer`.

| Group                | Method names                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Auth                 | `discoverHomeserver`, `loginPassword`, `loginSsoStart`, `loginSsoComplete`, `logout`, `currentSession`                   |
| Rooms / Spaces / DMs | `listSpaces`, `getSpaceTree`, `listRooms`, `getRoom`, `listDms`, `createDm`, `joinRoom`, `leaveRoom`                     |
| Timeline / Messages  | `getTimeline`, `sendMessage`, `editMessage`, `redactMessage`, `addReaction`, `removeReaction`, `markRead`                |
| Search               | `search`                                                                                                                 |
| Admin                | `listMembers`, `getPowerLevels`, `setPowerLevel`, `kickMember`, `banMember`, `unbanMember`, `redactEvent`, `getAuditLog` |
| Push                 | `enablePush`, `disablePush`, `pushStatus`                                                                                |
| Capabilities         | `capabilities`                                                                                                           |
| Events               | `subscribe`                                                                                                              |

## Data Layer Files

| File                                | Expected exports / functions                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------- |
| `src/data/data-layer.ts`            | `dataLayer`, `createDataLayer`                                                                |
| `src/data/tauri/TauriDataLayer.ts`  | `TauriDataLayer`, all `MatrixDataLayer` methods                                               |
| `src/data/tauri/event-router.ts`    | `createTauriEventRouter`, `mapTauriEventToDataLayerEvent`                                     |
| `src/data/tauri/invoke.ts`          | `tauriInvoke`, `tauriListen`                                                                  |
| `src/data/web/WebDataLayer.ts`      | `WebDataLayer`, all `MatrixDataLayer` methods                                                 |
| `src/data/web/adapters/auth.ts`     | `toServerInfoDTO`, `toSessionDTO`, `toSsoFlowDTO`                                             |
| `src/data/web/adapters/rooms.ts`    | `toRoomDTO`, `toRoomDetailDTO`                                                                |
| `src/data/web/adapters/spaces.ts`   | `toSpaceDTO`, `toSpaceTreeDTO`                                                                |
| `src/data/web/adapters/timeline.ts` | `toTimelineDTO`, `toEventDTO`, `toReactionDTO`                                                |
| `src/data/web/adapters/search.ts`   | `toSearchHitDTO`                                                                              |
| `src/data/web/adapters/admin.ts`    | `toMemberDTO`, `toPowerLevelsDTO`                                                             |
| `src/data/web/store-config.ts`      | `createIndexedDbStore`, `clearIndexedDbStore`, `estimateIndexedDbUsage`                       |
| `src/data/web/sliding-sync.ts`      | `createSlidingSyncClient`, `configureSlidingSyncLists`                                        |
| `src/data/web/push.ts`              | `isWebPushSupported`, `subscribeWebPush`, `unsubscribeWebPush`                                |
| `src/data/web/multi-tab.ts`         | `createTabLeaderElection`, `broadcastDataLayerEvent`                                          |
| `src/data/web/search-index.ts`      | `openSearchIndex`, `indexEvent`, `removeIndexedEvent`, `querySearchIndex`, `pruneSearchIndex` |

## Frontend Hooks

| File                                       | Expected exports                                                    |
| ------------------------------------------ | ------------------------------------------------------------------- |
| `src/hooks/auth/useSession.ts`             | `useSession`, `useCurrentSession`, `useLogout`                      |
| `src/hooks/auth/useLogin.ts`               | `usePasswordLogin`, `useSsoLogin`                                   |
| `src/hooks/auth/useHomeserverDiscovery.ts` | `useHomeserverDiscovery`                                            |
| `src/hooks/rooms/useRooms.ts`              | `useRooms`                                                          |
| `src/hooks/rooms/useRoom.ts`               | `useRoom`                                                           |
| `src/hooks/timeline/useTimeline.ts`        | `useTimeline`                                                       |
| `src/hooks/timeline/useSendMessage.ts`     | `useSendMessage`                                                    |
| `src/hooks/timeline/useEditMessage.ts`     | `useEditMessage`                                                    |
| `src/hooks/timeline/useRedactMessage.ts`   | `useRedactMessage`                                                  |
| `src/hooks/timeline/useReactions.ts`       | `useAddReaction`, `useRemoveReaction`                               |
| `src/hooks/rooms/useReadReceipts.ts`       | `useMarkRead`                                                       |
| `src/hooks/spaces/useSpaces.ts`            | `useSpaces`                                                         |
| `src/hooks/spaces/useSpaceTree.ts`         | `useSpaceTree`                                                      |
| `src/hooks/dm/useDms.ts`                   | `useDms`, `useCreateDm`                                             |
| `src/hooks/search/useSearch.ts`            | `useSearch`                                                         |
| `src/hooks/admin/useMembers.ts`            | `useMembers`                                                        |
| `src/hooks/admin/usePowerLevels.ts`        | `usePowerLevels`, `useSetPowerLevel`, `useCan`                      |
| `src/hooks/admin/useAdminActions.ts`       | `useKickMember`, `useBanMember`, `useUnbanMember`, `useRedactEvent` |
| `src/hooks/admin/useAuditLog.ts`           | `useAuditLog`                                                       |
| `src/hooks/layout/useBreakpoint.ts`        | `useBreakpoint`                                                     |
| `src/hooks/layout/useOrientation.ts`       | `useOrientation`                                                    |

## Frontend Lib Files

| File                            | Expected exports / functions                                                  |
| ------------------------------- | ----------------------------------------------------------------------------- |
| `src/lib/query.ts`              | `queryClient`, `installDataLayerEventHandlers`, event-specific cache handlers |
| `src/lib/retry.ts`              | `withRetry`, `isRetryableError`, `getRetryDelay`                              |
| `src/lib/responsive.ts`         | `breakpoints`, `getBreakpoint`, `getDeviceClass`                              |
| `src/lib/error-presentation.ts` | `getErrorPresentation`                                                        |
| `src/lib/log.ts`                | `log`, `scrubLogPayload`                                                      |
| `src/lib/config.ts`             | `loadRuntimeConfig`, `getFeatureFlags`                                        |

## Frontend Components

Component exports are listed by file. Internal subcomponents are intentionally omitted.

| File                                           | Expected export              |
| ---------------------------------------------- | ---------------------------- |
| `src/components/layout/AppShell.tsx`           | `AppShell`                   |
| `src/components/layout/NavRail.tsx`            | `NavRail`                    |
| `src/components/layout/BottomTabs.tsx`         | `BottomTabs`                 |
| `src/components/layout/ThreePane.tsx`          | `ThreePane`                  |
| `src/components/layout/TwoPane.tsx`            | `TwoPane`                    |
| `src/components/layout/StackRouter.tsx`        | `StackRouter`                |
| `src/components/layout/Drawer.tsx`             | `Drawer`                     |
| `src/components/layout/Sheet.tsx`              | `Sheet`                      |
| `src/components/layout/SafeArea.tsx`           | `SafeArea`                   |
| `src/components/auth/LoginForm.tsx`            | `LoginForm`                  |
| `src/components/auth/SSOButton.tsx`            | `SSOButton`                  |
| `src/components/auth/ServerPicker.tsx`         | `ServerPicker`               |
| `src/components/rooms/RoomList.tsx`            | `RoomList`                   |
| `src/components/rooms/RoomHeader.tsx`          | `RoomHeader`                 |
| `src/components/rooms/MessageList.tsx`         | `MessageList`                |
| `src/components/messages/Composer.tsx`         | `Composer`                   |
| `src/components/messages/MessageBubble.tsx`    | `MessageBubble`              |
| `src/components/messages/ReactionPicker.tsx`   | `ReactionPicker`             |
| `src/components/messages/MessageActions.tsx`   | `MessageActions`             |
| `src/components/primitives/EmojiPicker.tsx`    | `EmojiPicker`                |
| `src/components/primitives/icons.tsx`          | `KebabIcon`, `SmilePlusIcon` |
| `src/components/rooms/TypingIndicator.tsx`     | `TypingIndicator`            |
| `src/components/spaces/SpaceTree.tsx`          | `SpaceTree`                  |
| `src/components/spaces/SpaceHeader.tsx`        | `SpaceHeader`                |
| `src/components/spaces/SpaceMemberPanel.tsx`   | `SpaceMemberPanel`           |
| `src/components/dm/DMList.tsx`                 | `DMList`                     |
| `src/components/dm/DMItem.tsx`                 | `DMItem`                     |
| `src/components/search/SearchBar.tsx`          | `SearchBar`                  |
| `src/components/search/SearchResults.tsx`      | `SearchResults`              |
| `src/components/search/SearchFilters.tsx`      | `SearchFilters`              |
| `src/components/admin/MemberList.tsx`          | `MemberList`                 |
| `src/components/admin/MemberRowMenu.tsx`       | `MemberRowMenu`              |
| `src/components/admin/RoleSelector.tsx`        | `RoleSelector`               |
| `src/components/admin/BanList.tsx`             | `BanList`                    |
| `src/components/admin/RedactDialog.tsx`        | `RedactDialog`               |
| `src/components/admin/ConfirmDangerDialog.tsx` | `ConfirmDangerDialog`        |
| `src/components/admin/RoomSettingsPanel.tsx`   | `RoomSettingsPanel`          |
| `src/components/admin/SpaceSettingsPanel.tsx`  | `SpaceSettingsPanel`         |
| `src/components/admin/AuditLogView.tsx`        | `AuditLogView`               |
| `src/components/admin/PermissionMatrix.tsx`    | `PermissionMatrix`           |

## Rust IPC Boundary

These functions are exposed as Tauri commands in `src-tauri/src/ipc/commands.rs`. Names use snake_case at the IPC boundary.

| Group                | Command names                                                                                                                       |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Auth                 | `discover_homeserver`, `login_password`, `login_sso_start`, `login_sso_complete`, `logout`, `current_session`                       |
| Rooms / Spaces / DMs | `list_spaces`, `get_space_tree`, `list_rooms`, `get_room`, `list_dms`, `create_dm`, `join_room`, `leave_room`                       |
| Timeline / Messages  | `get_timeline`, `send_message`, `edit_message`, `redact_message`, `add_reaction`, `remove_reaction`, `mark_read`                    |
| Search               | `search`                                                                                                                            |
| Admin                | `list_members`, `get_power_levels`, `set_power_level`, `kick_member`, `ban_member`, `unban_member`, `redact_event`, `get_audit_log` |
| Push                 | `enable_push`, `disable_push`, `push_status`                                                                                        |
| Config               | `get_runtime_config`, `reload_runtime_config`                                                                                       |

## Rust Modules

| File                                   | Expected public functions / types                                                                                                |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `src-tauri/src/main.rs`                | Tauri app bootstrap, command registration, event registration                                                                    |
| `src-tauri/src/config.rs`              | `load_runtime_config`, `watch_runtime_config`, `RuntimeConfig`                                                                   |
| `src-tauri/src/ipc/commands.rs`        | all Tauri command functions listed above                                                                                         |
| `src-tauri/src/ipc/events.rs`          | `emit_data_layer_event`, event payload types if not generated                                                                    |
| `src-tauri/src/ipc/models.rs`          | Rust DTO structs matching `shared-types/dtos/`                                                                                   |
| `src-tauri/src/ipc/errors.rs`          | `AppError`, `AppErrorCode`, error conversion helpers                                                                             |
| `src-tauri/src/matrix/session.rs`      | `discover_homeserver`, `login_password`, `login_sso_start`, `login_sso_complete`, `logout`, `current_session`, `restore_session` |
| `src-tauri/src/matrix/sync.rs`         | `start_sync`, `stop_sync`, `configure_sliding_sync`, `handle_sync_update`                                                        |
| `src-tauri/src/matrix/rooms.rs`        | `list_rooms`, `get_room`, `join_room`, `leave_room`                                                                              |
| `src-tauri/src/matrix/messages.rs`     | `get_timeline`, `send_message`, `edit_message`, `redact_message`, `add_reaction`, `remove_reaction`, `mark_read`                 |
| `src-tauri/src/matrix/spaces.rs`       | `list_spaces`, `get_space_tree`                                                                                                  |
| `src-tauri/src/matrix/admin.rs`        | `list_members`, `get_power_levels`, `set_power_level`, `kick_member`, `ban_member`, `unban_member`, `redact_event`               |
| `src-tauri/src/matrix/push.rs`         | `enable_push`, `disable_push`, `push_status`, `register_device_token`, `handle_token_rotation`                                   |
| `src-tauri/src/matrix/search/mod.rs`   | `open_search_index`, `index_event`, `remove_event`, `search`, `prune_index`                                                      |
| `src-tauri/src/matrix/search/query.rs` | `build_tantivy_query`                                                                                                            |
| `src-tauri/src/store/mod.rs`           | `open_store`, `clear_store`, `estimate_store_size`                                                                               |
| `src-tauri/src/store/queue.rs`         | `enqueue_outbound`, `drain_outbound`, `cancel_outbound`                                                                          |
| `src-tauri/src/audit/mod.rs`           | `emit_audit_entry`, `get_audit_log`, `filter_audit_log`                                                                          |
| `src-tauri/src/audit/schema.rs`        | Rust audit structs conforming to `shared-types/audit.ts`                                                                         |
| `src-tauri/src/audit/sinks.rs`         | `write_local_audit`, `send_remote_audit`                                                                                         |
| `src-tauri/src/log/mod.rs`             | `init_logging`, `log_event`, `scrub_log_payload`                                                                                 |

## Data Layer Events

These event names are emitted by both data layers through `MatrixDataLayer.subscribe`.

| Event name               |
| ------------------------ |
| `session.state`          |
| `room.updated`           |
| `room.removed`           |
| `space.updated`          |
| `timeline.event`         |
| `timeline.reaction`      |
| `timeline.redaction`     |
| `timeline.edit`          |
| `typing.changed`         |
| `presence.changed`       |
| `push.token_invalidated` |
| `audit.emitted`          |

## Tests

| File / directory                        | Expected tests                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------ |
| `src/data/__contract__/`                | Shared contract tests for every `MatrixDataLayer` method                       |
| `src/data/tauri/TauriDataLayer.test.ts` | Tauri invoke/listen mapping and event routing                                  |
| `src/data/web/WebDataLayer.test.ts`     | `matrix-js-sdk` adapter behavior and event routing                             |
| `src/data/web/adapters/*.test.ts`       | SDK object to DTO mapping tests                                                |
| `src/data/web/search-index.test.ts`     | indexing, search filters, pruning, quota behavior                              |
| `src/hooks/**/*.test.ts`                | hook behavior using mocked `MatrixDataLayer`                                   |
| `src/components/**/*.test.tsx`          | component states and interactions using mocked hooks/data                      |
| `src/lib/*.test.ts`                     | retry, error presentation, responsive helpers, scrubber                        |
| `src-tauri/src/**/*.rs`                 | Rust unit tests in `#[cfg(test)]` modules                                      |
| `src-tauri/tests/`                      | Rust integration tests for session, sync, timeline, admin, push, search, audit |
| `e2e/specs/`                            | web E2E smoke specs: sign-in, join room, send message, search, admin action    |

## Service Worker / PWA

M3 ships a **manifest-only, install-only** PWA shell. There is intentionally **no
service worker**: under IL-4 nothing may be cached at rest, so the app is
installable but not offline-capable (a reload re-authenticates). `public/sw.js`
is therefore **deferred to M6** (Web Push needs a service worker); if added it
must never cache API/media/secrets.

| File                           | Status                                                            |
| ------------------------------ | ----------------------------------------------------------------- |
| `public/manifest.webmanifest`  | ✅ shipped — name/start_url/scope/standalone/theme_color + icons  |
| `public/icon.svg`              | ✅ shipped — scalable app icon (SVG)                              |
| `public/icon-fullbleed.svg`    | ✅ shipped — opaque source for the raster icons                   |
| `public/icon-{192,512}.png`    | ✅ shipped — concrete PNG sizes (generated)                       |
| `public/icon-512-maskable.png` | ✅ shipped — Android maskable icon                                |
| `public/apple-touch-icon.png`  | ✅ shipped — iOS Web Clip (PNG; Apple ignores SVG)                |
| `scripts/generate-icons.mjs`   | ✅ shipped — rasterizes the PNGs from the SVG (`npm run icons`)   |
| `public/sw.js`                 | ⏳ deferred to M6 (push): install/activate/push/notificationclick |

## Configuration Files

| File                                         | Purpose                                                     |
| -------------------------------------------- | ----------------------------------------------------------- |
| `config-templates/commercial.toml`           | Example commercial runtime config                           |
| `config-templates/managed.toml`              | Example managed deployment runtime config                   |
| `src-tauri/config-templates/commercial.toml` | Mobile copy of commercial example if kept under `src-tauri` |
| `src-tauri/config-templates/managed.toml`    | Mobile copy of managed example if kept under `src-tauri`    |

## Resolved Naming Decisions

- **Push methods:** `enablePush` / `disablePush` / `pushStatus` on `MatrixDataLayer`; `enable_push` / `disable_push` / `push_status` at the Tauri IPC boundary. Each data layer acquires APNS/FCM/Web Push subscriptions internally.
- **Audit DTOs location:** `shared-types/audit.ts` (top level of `shared-types/`, not under `dtos/`). Rust structs in `src-tauri/src/audit/schema.rs` conform to it.
- **Event typing helper for `subscribe`:** `EventByType<T>` (see Section 6 of the design spec).

## Open Naming Decisions

- **Config loading ownership.** Decide whether runtime config loading lives in `src/lib/config.ts`, `src/data/config.ts`, or is split (e.g., Tauri-side config loading inside `src/data/tauri/`, web-side inside `src/data/web/`, with a shared TS interface in `src/lib/config.ts`). Spec leaves this to implementation.
