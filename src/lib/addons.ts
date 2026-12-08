import type { RuntimeConfig } from "./config";
import { resolveForgeOrigin, resolveWorkspaceOrigin } from "./config";

/**
 * The add-on registry: the single source of truth for which optional tiers a
 * deployment has turned on and their wiring. Every surface reads a tier through
 * `useAddon(id)` (see `use-addons.ts`) rather than branching on a raw config field,
 * so "is this tier on?" has ONE answer computed ONE way. A tier is enabled iff its
 * wiring is configured — there is no separate flag to drift out of sync.
 */
export type AddonId = "boards" | "design" | "forge" | "workspace";

/**
 * Where a tier lives, which fixes its uniform "off" rendering:
 * - `room`     — a per-room artifact tier (Boards, Design). Off ⇒ its create
 *                affordances and catalogue entries are not rendered.
 * - `activity` — an Activity-hub tier (Forge, Workspace). Off ⇒ the hub shows a
 *                "not connected" placeholder (Forge today). The Workspace hub surface
 *                is reserved: it renders nothing in sub-project A and ships with B.
 */
export type AddonSurface = "room" | "activity";

export interface BoardsWiring {
  /** The jam-sync relay MXID, e.g. `@jam-sync:agency.gov`. */
  serviceUserId: string;
}
// NOTE: the board edit/manage POWER LEVELS are deliberately NOT part of this wiring.
// They are board-management POLICY that applies to design boards too and must hold
// even when the jam tier is off, so they live on `config.boards` and are read from
// there directly — the registry only models a tier's on/off + service wiring.
export interface DesignWiring {
  /** The design-gateway MXID, e.g. `@design-sync:agency.gov`. */
  serviceUserId: string;
}
export interface ForgeWiring {
  /** The app-origin-isolated forge origin (already validated by resolveForgeOrigin). */
  origin: string;
}
export interface WorkspaceWiring {
  /** The app-origin-isolated workspace origin (reserved for CryptPad, sub-project B). */
  origin: string;
  serviceUserId: string | null;
}

/**
 * A tier's resolved state. Discriminated on `enabled` so a consumer that checks it
 * gets `wiring` narrowed to non-null for free:
 *
 *   const a = useAddon("design");
 *   if (a.enabled) use(a.wiring.serviceUserId); // typed, no null check
 */
export type AddonState<W> =
  | { id: AddonId; label: string; surface: AddonSurface; enabled: true; wiring: W }
  | { id: AddonId; label: string; surface: AddonSurface; enabled: false; wiring: null };

export interface AddonRegistry {
  boards: AddonState<BoardsWiring>;
  design: AddonState<DesignWiring>;
  forge: AddonState<ForgeWiring>;
  workspace: AddonState<WorkspaceWiring>;
}

function addonState<W>(
  id: AddonId,
  label: string,
  surface: AddonSurface,
  wiring: W | null,
): AddonState<W> {
  return wiring === null
    ? { id, label, surface, enabled: false, wiring: null }
    : { id, label, surface, enabled: true, wiring };
}

/**
 * Derive the registry from the active runtime config.
 *
 * Forge/workspace fold in the app-origin isolation check (via `resolve*Origin`), so
 * this reads `window` transitively exactly as the Activity hub already does; in a
 * non-DOM context it degrades identically (the resolvers guard `typeof window`).
 */
export function addonRegistry(config: RuntimeConfig): AddonRegistry {
  const forgeOrigin = resolveForgeOrigin(config);
  const workspaceOrigin = resolveWorkspaceOrigin(config);
  return {
    boards: addonState<BoardsWiring>(
      "boards",
      "Boards",
      "room",
      config.boardServiceUserId === null ? null : { serviceUserId: config.boardServiceUserId },
    ),
    design: addonState<DesignWiring>(
      "design",
      "Design",
      "room",
      config.designServiceUserId === null ? null : { serviceUserId: config.designServiceUserId },
    ),
    forge: addonState<ForgeWiring>(
      "forge",
      "Git",
      "activity",
      forgeOrigin === null ? null : { origin: forgeOrigin },
    ),
    workspace: addonState<WorkspaceWiring>(
      "workspace",
      "Workspace",
      // Back to the ACTIVITY hub the slot was reserved as. Documents are
      // user-owned objects in gateway custody, not room artifacts, so there is one
      // corpus to show in one place. A room's Activities panel still lists the
      // documents shared into it — that is a view of the same corpus, not a
      // separate tier, so the hub remains the tier's primary surface.
      "activity",
      workspaceOrigin === null
        ? null
        : { origin: workspaceOrigin, serviceUserId: config.workspaceServiceUserId },
    ),
  };
}

/**
 * The configured service-account MXIDs (jam relay + design gateway) — the accounts
 * a *service* signs in as, kept out of member lists / counts / rosters and gathered
 * under a Services section. Reads the two ids directly (the same rule the registry
 * uses for those tiers' `enabled`), so it stays pure and never triggers the
 * forge/workspace `window` isolation check. Relocated here from `config.ts` so the
 * registry owns every tier's derivation in one place.
 */
export function serviceAccountIds(config: RuntimeConfig): ReadonlySet<string> {
  const ids = new Set<string>();
  if (config.boardServiceUserId !== null) ids.add(config.boardServiceUserId);
  if (config.designServiceUserId !== null) ids.add(config.designServiceUserId);
  if (config.workspaceServiceUserId !== null) ids.add(config.workspaceServiceUserId);
  return ids;
}
