# chat-forge-gateway

The authorising reverse proxy for the embedded **Forgejo** git forge — the same
shape as `design-gateway/`: the browser talks only to this gateway (same-origin,
under `/forge`), and the gateway is the one place that holds a Forgejo credential.
Every request will be admitted only after its short-lived Matrix-scoped ticket is
re-graded against the room ACLs, then forwarded to a private Forgejo with a
server-side identity injected — so a client can never reach Forgejo directly.

## Status — A1a (skeleton)

This slice ships the service scaffolding only:

- `GET /health` answers `200`.
- Config is read from the environment (`config.ts`).
- The upstream transport (`forward.ts`) is implemented and tested.
- **Every other route fails closed with `501`** — the gateway must never be an
  open proxy to the private Forgejo. The ticket verification + Matrix-ACL
  mediation that decides who may reach upstream lands in **A1b**, and until then
  nothing is forwarded.

## Run (dev)

Bring up Forgejo (`docker compose up -d forgejo`, exposed on `:3000`), then:

```
cd forge-gateway && npm install && npm run dev
```

`main.ts` loads `.env.dev` (`PORT`, `FORGE_UPSTREAM_ORIGIN`) when a variable is
otherwise unset, mirroring jam-sync. Vite proxies `/forge` → `:8790`.
