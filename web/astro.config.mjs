// @ts-check
import { defineConfig } from 'astro/config';

/**
 * Icons the app shows through <rux-icon icon="...">.
 *
 * Astro UXDS ships about a thousand icons behind a table of dynamic imports.
 * Bundled as is, that table costs 50 KB and turns every icon into its own
 * request. This list replaces the table at build time, so exactly these icons
 * travel inside the main bundle and nothing else is emitted.
 */
const ICONS = [
  'add', 'archive', 'arrow-back', 'attach-file', 'audiotrack', 'autorenew', 'brightness-4', 'brightness-7',
  'chat', 'clear', 'cloud-download', 'cloud-upload', 'delete', 'delete-forever', 'description', 'done',
  'done-all', 'edit', 'error-outline', 'file-copy', 'folder', 'get-app', 'image', 'insert-drive-file',
  'link', 'lock', 'movie', 'person', 'person-add', 'refresh', 'restore-from-trash', 'schedule', 'search',
  'send', 'settings', 'star', 'star-border', 'verified-user', 'visibility', 'visibility-off', 'vpn-key',
];

/** @returns {import('vite').Plugin} */
function astroUxIcons() {
  return {
    name: 'astronote:astro-ux-icons',
    enforce: 'pre',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').includes('/astro-web-components/dist/components/rux-icon2.js')) return null;
      const start = code.indexOf('const s={');
      const end = code.indexOf('}', start);
      if (start < 0 || end < 0) this.error('rux-icon changed shape; update the icon plugin in astro.config.mjs');
      const imports = ICONS.map((name, i) => `import i${i} from "./${name}.js";`).join('');
      const table = ICONS.map((name, i) => `${JSON.stringify(name)}:()=>Promise.resolve({default:i${i}})`).join(',');
      return { code: `${imports}${code.slice(0, start)}const s={${table}}${code.slice(end + 1)}`, map: null };
    },
  };
}

export default defineConfig({
  output: 'static',
  trailingSlash: 'always',
  // Pages are prefetched when a link is hovered or touched, so a click swaps instantly.
  prefetch: { prefetchAll: true, defaultStrategy: 'hover' },
  build: {
    // One cached stylesheet for every page, so navigation fetches only a small HTML file.
    inlineStylesheets: 'never',
    format: 'directory',
  },
  // The Rust server sets a strict Content-Security-Policy, so no script is ever inlined.
  vite: {
    plugins: [astroUxIcons()],
    build: {
      assetsInlineLimit: 0,
      target: 'es2022',
    },
    worker: { format: 'es' },
    server: {
      // `npm run dev` talks to a locally running astronote-server.
      proxy: {
        '/v1': { target: 'http://127.0.0.1:8787', ws: true },
        '^/config[.]json$': { target: 'http://127.0.0.1:8787' },
      },
    },
  },
  devToolbar: { enabled: false },
});
