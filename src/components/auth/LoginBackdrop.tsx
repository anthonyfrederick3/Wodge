import { useEffect, useRef, useState } from "react";
import { useTheme } from "../../hooks/useTheme";

/** Dossier report's backdrop speed — slow drift, ambient not distracting. */
const BACKDROP_SPEED = 0.1;

/**
 * The paper-shaders dithering backdrop (the dossier report's own aesthetic),
 * scoped to the signed-out login screen by stakeholder decision — the
 * doctrine's no-cinematic-motion-in-chat rule keeps it out of the shell.
 *
 * Contract (dossier §non-negotiables): lazy-only (dynamic import — the
 * startup-bundle gate fails CI if it ever goes eager), paused when the tab is
 * hidden, a static frame under reduced motion, and a pure-CSS radial-dot
 * fallback when WebGL2 is unavailable. Colors approximate the oklch tokens in
 * hex for the WebGL uniforms (the shader can't read CSS vars); CSS proper
 * uses the real tokens.
 */
export function LoginBackdrop() {
  const hostRef = useRef<HTMLDivElement>(null);
  const { resolved } = useTheme();
  const [webglFailed, setWebglFailed] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return undefined;
    // jsdom has no matchMedia — treat as "motion allowed" there.
    type MediaQueryLike = Pick<
      MediaQueryList,
      "matches" | "addEventListener" | "removeEventListener"
    >;
    const reduced: MediaQueryLike =
      typeof matchMedia === "function"
        ? matchMedia("(prefers-reduced-motion: reduce)")
        : {
            matches: false,
            addEventListener: () => {
              /* stub: no media query in jsdom */
            },
            removeEventListener: () => {
              /* stub: no media query in jsdom */
            },
          };
    // Boxed so TS's closure narrowing doesn't misread the async boundary
    // (the cleanup flips it after the import resolves).
    const ctl = { disposed: false };
    let mount: { setSpeed: (s: number) => void; dispose: () => void } | null = null;

    const sync = (): void => {
      mount?.setSpeed(reduced.matches || document.hidden ? 0 : BACKDROP_SPEED);
    };

    void (async () => {
      try {
        // Lazy-only by design (dossier non-negotiable 6): 75.6kB of WebGL must
        // never enter the startup chunk — scripts/startup-bundle.mjs CI-gates
        // this package out of the eager graph. Static import is therefore
        // intentionally impossible here (same pattern as selectDataLayer).
        const P = await import("@paper-design/shaders");
        if (ctl.disposed) return;
        mount = new P.ShaderMount(
          host,
          P.ditheringFragmentShader,
          {
            u_colorBack: P.getShaderColorFromString("#00000000"),
            // fg 18% (light) / 95% (dark) at ~40% alpha — token approximations.
            u_colorFront: P.getShaderColorFromString(
              resolved === "dark" ? "#e8e8e855" : "#17171766",
            ),
            u_shape: P.DitheringShapes.simplex,
            u_type: P.DitheringTypes["4x4"],
            u_pxSize: 2,
            u_fit: P.ShaderFitOptions.cover,
            u_scale: 1,
            u_rotation: 0,
            u_offsetX: 0,
            u_offsetY: 0,
            u_originX: 0.5,
            u_originY: 0.5,
            u_worldWidth: 0,
            u_worldHeight: 0,
          },
          undefined,
          reduced.matches || document.hidden ? 0 : BACKDROP_SPEED,
        );
      } catch {
        // No WebGL2 (or a shader compile failure): the CSS dot fallback stays.
        if (!ctl.disposed) setWebglFailed(true);
        return;
      }
      sync();
      reduced.addEventListener("change", sync);
      document.addEventListener("visibilitychange", sync);
    })();

    return () => {
      ctl.disposed = true;
      reduced.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
      mount?.dispose();
      // Belt-and-suspenders: if ShaderMount threw AFTER inserting its canvas
      // (partial WebGL init), `mount` is null so dispose() can't remove it.
      // Clear the host so a failed attempt — or a theme-change re-run — can't
      // leave an orphan canvas to accumulate. The host has no React children
      // (the canvas is imperative), so this only removes the shader's node.
      host.replaceChildren();
    };
  }, [resolved]);

  return (
    <div
      ref={hostRef}
      aria-hidden="true"
      className={`shader-backdrop${webglFailed ? " shader-backdrop--fallback" : ""}`}
    />
  );
}
