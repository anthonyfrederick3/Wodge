# The frontend (React app)

The frontend is a React + TypeScript SPA. It is written entirely against the
[data-layer contract](data-layer.md) and TanStack Query — it never imports a
Matrix SDK, and (almost) never fetches directly. ~74 components and ~45 hooks.

## Boot sequence

[`src/main.tsx`](../../src/main.tsx) is small and worth reading in full. It:

1. Creates the logger and the [`QueryClient`](../../src/lib/query.ts).
2. Kicks off **two independent async tasks in parallel**:
   - `selectDataLayer(...)` — resolves the runtime's backend and, as a side
     effect, loads its lazy chunk (matrix-js-sdk or the Tauri bridge).
   - `loadRuntimeConfig()` — fetches the deployment's `/config.json`.
3. Once config resolves, renders the provider stack and mounts `<App>`. The
   data-layer promise is consumed inside `DataLayerSuspense` via React 19's
   `use()`, so the app shows a loading shell until the backend chunk is ready.
4. On native, reveals the (initially hidden) Tauri window after the first painted
   frame — the anti-flash path.

If `config.json` can't load in production, boot **fails closed**: a static
"contact your administrator" message instead of a blank screen or insecure
defaults.

The provider stack (outermost → innermost):

```
ConfigProvider → LoggerProvider → QueryClientProvider → DataLayerSuspense → App
```

## Runtime configuration (build once, deploy anywhere)

The app is built once and configured per-deployment at load time.
[`loadRuntimeConfig`](../../src/lib/config.ts) fetches `/config.json` and merges
it per-field over compiled defaults: the **homeserver URL**, **branding**
(`appName`), and **feature flags** (`allowPasswordLogin`, `allowSso`). This keeps
environment specifics out of the image (see [go-live.md](../go-live.md) and
[`deploy/`](../../deploy/)). `ConfigProvider` exposes it via context so the login
screen paints with the correct homeserver/branding on the first frame.

## The query/hook seam

Components do not call the data layer directly. They call **hooks**
([`src/hooks/`](../../src/hooks/)) that wrap data-layer methods in TanStack Query:

- **Reads** are `useQuery` (e.g. `useRooms`, `useSpaces`, `useTimeline`,
  `useMembers`, `usePowerLevels`, `useServerUsers`). Query keys are structured so
  the event bus can invalidate them precisely.
- **Writes** are `useMutation` (e.g. `useCreateSpace`, `useSendMessage`,
  `useDeactivateUser`), which invalidate the affected reads on success.
- Pushed backend changes arrive through the [data-layer event bus](data-layer.md#pushed-updates-the-event-bus)
  and are translated into invalidations centrally in
  [`src/lib/query.ts`](../../src/lib/query.ts) — so a new message re-renders the
  timeline without any component subscribing to sync.

TanStack Query is therefore the app's server-state cache and reactivity engine;
the data layer is its fetcher. Local UI state stays in component `useState`.

This seam is why the same components work on web, native, and the in-memory test
layer unchanged: they only ever see hooks returning DTOs.

## Components

[`src/components/`](../../src/components/) — grouped by area (auth, rooms,
messages, spaces, members/admin, primitives). The shell is a few load-bearing
pieces:

- **`Shell`** — the signed-in frame: the conversation **rail** (collapsible
  Direct-messages / Rooms sections + spaces), the active room/DM, and the account
  menu. Replaced by the **manage console** in admin mode.
- **`RoomView`** — a room's header (name, member count, E2EE indicator), the
  virtualized timeline, and the composer.
- **`ManageConsole`** — the admin surface: server Users and All-rooms views
  (Synapse Admin API via the signed-in admin's own token), the cross-room "All
  members" aggregate, and per-space/room management, plus the audit-log viewer.
- **`auth/LoginForm`** — password + per-IdP SSO, gated on discovered server
  capabilities (fails open to config).

Rendering is **DTO-driven**: components receive DTOs from hooks and render them;
they don't reshape SDK data. Shared UI (buttons, inputs, avatars that fetch
`mxc://` blobs to object URLs for the IL‑4 no-disk-cache path, inline
confirm/error, filterable lists, async-state wrappers) lives in
[`components/primitives/`](../../src/components/primitives/).

## Lists and performance

Long lists (timelines, room lists) use `content-visibility` to skip off-screen
paint, and the timeline uses TanStack Virtual for windowing. True DOM-bounding
virtualization is deferred (latent-scale only) — see the roadmap. The matrix-js-sdk
chunk is code-split off the first-paint path (see [data-layer.md](data-layer.md)).

## Conventions

- **Errors**: hooks surface typed `DataLayerError` codes; surfaces render them
  inline (via `InlineError` / `AsyncStates`) and suppress the global toast where
  a local message is better. The UI branches on `code`, never on message text.
- **Accessibility**: interactive elements carry roles/labels (enforced by
  `eslint-plugin-jsx-a11y`), which also makes them addressable by the Playwright
  e2e specs.
- **No direct network / storage** in components — that all lives behind the data
  layer, which is where the IL‑4 rules are enforced and audited.
