# Bub v2 SVG assets

Production vector translations of the locked Bub v2 raster identity. All assets are self-contained, accessible SVGs with no external images or fonts.

- Use `bub-logo-mark.svg` for compact brand marks and as the source for favicon exports.
- Use `bub-app-icon.svg` as the master app-icon artwork; apply platform-specific masks during export.
- Use the pose files for empty states and product illustration. Their 512 × 512 viewBox makes responsive sizing straightforward.
- `bub-idle-animated.svg` includes CSS bob, wave, blink, and typing-dot motion and automatically becomes static when `prefers-reduced-motion: reduce` is active.

For HTML, embed with `<img>` for static rendering or `<object type="image/svg+xml">` when the animated asset should run independently. Preserve the SVG `aria-label` when embedding inline; otherwise provide equivalent `alt` text on the host element.

Brand color: `#2F6DF6`. Keep the three white belly dots equal, horizontal, and exactly three in every derivative.
