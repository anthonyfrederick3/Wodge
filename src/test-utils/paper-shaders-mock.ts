import { vi } from "vitest";

// Test double for @paper-design/shaders, wired via vite.config's test.alias.
//
// The real ShaderMount opens a WebGL canvas (jsdom has no getContext) and injects
// a modern-CSS stylesheet jsdom can't parse — so the untouched library spews
// hundreds of "Not implemented: getContext" + "Could not parse CSS" errors across
// every test that renders the signed-out screen's LoginBackdrop. This stub is a
// no-op mount: LoginBackdrop's shader path runs without touching the DOM. The real
// dithering visual is a browser concern (verified by eye + the reduced-motion /
// no-WebGL2 fallbacks), never in jsdom.

export class ShaderMount {
  // Called by LoginBackdrop's reduced-motion / visibility sync.
  setSpeed = vi.fn();
  dispose = vi.fn();
}

export const ditheringFragmentShader = "";
export const getShaderColorFromString = (): [number, number, number, number] => [0, 0, 0, 0];
export const DitheringShapes = { simplex: 0 } as const;
export const DitheringTypes = { "4x4": 0 } as const;
export const ShaderFitOptions = { cover: 0 } as const;
