import { describe, it, expect } from "vitest";
// `?raw` (Vite) inlines each file's text — no Node fs/types needed, and a missing
// file fails the import outright, which is itself an existence guard.
import manifestRaw from "../public/manifest.webmanifest?raw";
import iconRaw from "../public/icon.svg?raw";
import indexHtml from "../index.html?raw";
// `?url` resolves the asset path — the import fails outright if the PNG is
// missing, so these double as existence guards for the rasterized icons.
import icon192Url from "../public/icon-192.png?url";
import icon512Url from "../public/icon-512.png?url";
import iconMaskableUrl from "../public/icon-512-maskable.png?url";
import appleTouchUrl from "../public/apple-touch-icon.png?url";

interface Manifest {
  name: string;
  short_name: string;
  start_url: string;
  scope: string;
  display: string;
  theme_color: string;
  icons: { src: string; type: string; sizes: string; purpose: string }[];
}

const manifest = JSON.parse(manifestRaw) as Manifest;

describe("PWA shell", () => {
  it("ships a valid, installable web manifest", () => {
    expect(manifest.name).toBe("AstroNote");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.icons.length).toBeGreaterThan(0);
  });

  it("declares a maskable PNG icon (installs cleanly on Android)", () => {
    const maskable = manifest.icons.find((i) => i.purpose.includes("maskable"));
    expect(maskable?.type).toBe("image/png");
  });

  it("provides concrete PNG sizes (192 + 512) alongside the SVG", () => {
    const sizes = manifest.icons.map((i) => i.sizes);
    expect(sizes).toContain("192x192");
    expect(sizes).toContain("512x512");
    expect(iconRaw).toContain("<svg"); // SVG kept as a scalable extra
    // The referenced PNGs exist (the ?url imports above would fail otherwise).
    for (const url of [icon192Url, icon512Url, iconMaskableUrl, appleTouchUrl]) {
      expect(url.length).toBeGreaterThan(0);
    }
  });

  it("index.html links the manifest, theme-color, and a PNG apple-touch-icon", () => {
    expect(indexHtml).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(indexHtml).toContain('name="theme-color"');
    // iOS Web Clip needs a PNG apple-touch-icon, not an SVG.
    expect(indexHtml).toContain('rel="apple-touch-icon" href="/apple-touch-icon.png"');
  });

  it("the manifest theme-color matches the index.html meta", () => {
    expect(indexHtml).toContain(`name="theme-color" content="${manifest.theme_color}"`);
  });

  // IL-4: no service worker — nothing (messages/secrets/static) is cached to
  // disk, so a reload re-authenticates. Guard against one slipping in unreviewed.
  it("registers no service worker (IL-4: nothing cached at rest)", () => {
    expect(indexHtml).not.toMatch(/serviceWorker|registerSW/);
  });
});
