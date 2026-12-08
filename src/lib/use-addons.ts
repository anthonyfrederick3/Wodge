import { useMemo } from "react";
import { useRuntimeConfig } from "./config-context";
import { addonRegistry, type AddonId, type AddonRegistry } from "./addons";

/**
 * The whole add-on registry for the active deployment, memoised on the config
 * identity (the config object is stable for a deployment's lifetime).
 */
export function useAddonRegistry(): AddonRegistry {
  const config = useRuntimeConfig();
  return useMemo(() => addonRegistry(config), [config]);
}

/**
 * One tier's typed state — the single way a surface reads whether an add-on is on
 * and its wiring. `useAddon("design").enabled` narrows `.wiring` to non-null.
 */
export function useAddon<K extends AddonId>(id: K): AddonRegistry[K] {
  return useAddonRegistry()[id];
}
