// Rasterize the PWA app icons from public/icon-fullbleed.svg.
// Run with: npm run icons   (regenerate after editing the source SVG)
import { Resvg } from "@resvg/resvg-js";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const svg = readFileSync(resolve(root, "public/icon-fullbleed.svg"), "utf8");

/** [output path, pixel size]. apple-touch-icon is 180; the rest are PWA sizes. */
const targets = [
  ["public/apple-touch-icon.png", 180],
  ["public/icon-192.png", 192],
  ["public/icon-512.png", 512],
  ["public/icon-512-maskable.png", 512],
];

for (const [path, size] of targets) {
  const png = new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng();
  writeFileSync(resolve(root, path), png);
  console.log(`wrote ${path} (${size}px, ${png.length} bytes)`);
}
