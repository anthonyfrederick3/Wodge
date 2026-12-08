/**
 * Forge origin-isolation BROWSER GATE (standalone; run with `npx tsx`).
 *
 * Asserts, in Chromium, the cross-origin boundary the isolation relies on:
 *   - CORS mint is readable ONLY from the pinned app origin (evil is CORS-blocked)
 *   - the forge may be FRAMED only by the app origin (frame-ancestors blocks evil)
 *   - the forge document is SOP-isolated from its (cross-origin) embedder
 *
 * Requires the REAL forge-gateway running on the test origins below (no Forgejo /
 * Matrix — it exercises the unauthenticated 401/CORS/framing paths). If the
 * gateway isn't reachable it SKIPS (exit 0). Start it with:
 *   PORT=5274 NODE_ENV=test FORGE_APP_ORIGIN=http://app.localtest.me:5273 \
 *   FORGE_ORIGIN=http://forge.localtest.me:5274 \
 *   FORGE_UPSTREAM_ORIGIN=http://127.0.0.1:3999 HOMESERVER_URL=http://127.0.0.1:8008 \
 *   FORGE_TICKET_KEY="$(openssl rand -base64 32)" forge-gateway/node_modules/.bin/tsx forge-gateway/src/main.ts
 *
 * The SameSite cookie/hostname decision is settled separately by the cookie spike.
 */
import http from "node:http";
import { chromium } from "@playwright/test";

const GATEWAY_PORT = 5274;
const APP_PORT = 5273;
const EVIL_PORT = 5280;
const APP_ORIGIN = `http://app.localtest.me:${APP_PORT}`;
const EVIL_ORIGIN = `http://evil.localtest.me:${EVIL_PORT}`;
const FORGE_ORIGIN = `http://forge.localtest.me:${GATEWAY_PORT}`;
const log = (m: string) => console.error(`[gate] ${m}`);

const pageHtml = () =>
  `<!doctype html><meta charset=utf-8><body><script>
window.__gate = (async function(){
  var FORGE = ${JSON.stringify(FORGE_ORIGIN)};
  var out = { origin: location.origin, mint: null, frameSop: null };
  try {
    var r = await fetch(FORGE + "/forge/_gateway/session", { method:"POST", credentials:"include", signal: AbortSignal.timeout(3000) });
    out.mint = { corsReadable:true, status:r.status };
  } catch (e) { out.mint = { corsReadable:false, error:String(e && e.name || e) }; }
  out.frameSop = await new Promise(function(resolve){
    var f=document.createElement("iframe"), settled=false;
    function finish(v){ if(!settled){settled=true;resolve(v);} }
    f.onload=function(){ try { void f.contentDocument.body; finish("readable"); } catch(_) { finish("sop-blocked"); } };
    f.src = FORGE + "/forge/";
    document.body.appendChild(f);
    setTimeout(function(){ finish("timeout"); }, 3000);
  });
  return out;
})();
</script></body>`;

const mk = () =>
  http.createServer((_q, s) => {
    s.writeHead(200, { "content-type": "text/html" });
    s.end(pageHtml());
  });
const appSrv = mk();
const evilSrv = mk();
const listen = (srv: http.Server, port: number): Promise<void> =>
  new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", () => resolve());
  });

type Probe = {
  result: { mint: { corsReadable: boolean; status?: number }; frameSop: string };
  csp: number;
};

async function main(): Promise<number> {
  try {
    const h = await fetch(`http://127.0.0.1:${GATEWAY_PORT}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!h.ok) throw new Error(`health ${h.status}`);
  } catch {
    log(`SKIP: gateway not reachable at ${FORGE_ORIGIN} (see header for how to start it)`);
    return 0;
  }
  await listen(appSrv, APP_PORT);
  await listen(evilSrv, EVIL_PORT);
  log("harness up + gateway healthy");
  const browser = await chromium.launch();
  const probe = async (origin: string): Promise<Probe> => {
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    let csp = 0;
    p.on("console", (m) => {
      if (/frame-ancestors|Refused to (frame|display)/i.test(m.text())) csp++;
    });
    await p.goto(`${origin}/`, { timeout: 15000 });
    const result = (await p.evaluate(
      () => (window as unknown as { __gate: unknown }).__gate,
    )) as Probe["result"];
    await ctx.close();
    return { result, csp };
  };
  const app = await probe(APP_ORIGIN);
  log(`app:  ${JSON.stringify(app.result)} csp=${app.csp}`);
  const evil = await probe(EVIL_ORIGIN);
  log(
    `evil: mint=${JSON.stringify(evil.result.mint)} frameSop=${evil.result.frameSop} csp=${evil.csp}`,
  );
  await browser.close();

  const checks: [string, boolean][] = [
    [
      "app origin CAN read the CORS mint (401)",
      app.result.mint.corsReadable && app.result.mint.status === 401,
    ],
    ["evil origin is CORS-BLOCKED from the mint", evil.result.mint.corsReadable === false],
    // A frame-ancestors block still fires the iframe's onload on an error page,
    // so frameSop reads "sop-blocked" either way — the RELIABLE block signal is
    // the CSP violation the browser logs. App: allowed (no violation) + its
    // cross-origin doc is unreadable. Evil: a frame-ancestors violation is logged.
    [
      "app origin CAN frame the forge (no CSP block); doc SOP-isolated",
      app.csp === 0 && app.result.frameSop === "sop-blocked",
    ],
    ["evil origin is frame-ancestors BLOCKED (CSP violation logged)", evil.csp > 0],
  ];
  let ok = true;
  for (const [name, pass] of checks) {
    console.log(`${pass ? "PASS" : "FAIL"}  ${name}`);
    if (!pass) ok = false;
  }
  return ok ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} catch (e) {
  log(`ERROR: ${(e as Error).stack ?? String(e)}`);
} finally {
  appSrv.close();
  evilSrv.close();
}
process.exit(code);
