# Railway test deploy — AstroNote + throwaway Synapse

A self-contained test environment on Railway: the AstroNote web SPA plus its own
Synapse homeserver. **Test-only** — SQLite, open registration, Synapse-as-root.
Do not put real data in it. Tighten before anything beyond testing.

Two services in one Railway project:

| Service   | Source                        | Listens | Public domain target port |
| --------- | ----------------------------- | ------- | ------------------------- |
| `synapse` | `deploy/railway/synapse/`     | 8008    | 8008                      |
| `web`     | `deploy/railway/` (built SPA) | 8080    | 8080                      |

The web tier is driven by one variable, `HOMESERVER_URL`, which fills both the
runtime `/config.json` and the CSP `connect-src`. If it's wrong or unset, the
app fails closed (blank) — that's intentional.

---

## 0. Prerequisites (you, in this terminal)

Install the Railway CLI and log in — the login is browser-interactive, so run it
yourself with the `!` prefix so its output lands in this session:

```
! npm i -g @railway/cli        # or: brew install railway
! railway login
```

Then create the project (once):

```
! railway init                 # name it e.g. chat-test; note the project
```

Tell me when you're logged in and the project exists — I'll drive the deploys
from there. The service/volume/domain creation below is dashboard-interactive
(railway.app), so we'll do those together; I'll handle the `railway up` deploys.

---

## 1. Synapse service (deploy first — the web tier needs its URL)

In the Railway dashboard, in your project:

1. **New → Empty Service**, name it `synapse`.
2. **Settings → Networking → Generate Domain**, target port **8008**. Copy the
   host it gives you, e.g. `synapse-production-abcd.up.railway.app`.
3. **Variables** → add `SYNAPSE_SERVER_NAME` = that host (no `https://`, no
   trailing slash). e.g. `synapse-production-abcd.up.railway.app`.
4. **Settings → Volumes** → add a volume mounted at **`/data`** (1 GB is plenty).

Then deploy from this repo (I run this once you've done 1–4):

```
cd deploy/railway/synapse
railway up --service synapse
```

Verify (replace the host):

```
! curl -s https://synapse-production-abcd.up.railway.app/_matrix/client/versions
```

You should get a JSON list of `versions`. If it 502s, check the deploy logs —
Synapse's first boot generates its key + secrets on the volume and can take a
minute.

---

## 2. Web service

1. In the dashboard, **New → Empty Service**, name it `web`.
2. **Variables** → add `HOMESERVER_URL` = `https://<the synapse host>` — the full
   origin, e.g. `https://synapse-production-abcd.up.railway.app`.
3. **Settings → Networking → Generate Domain**, target port **8080**.

Then build + deploy the SPA. This builds locally (so Railway needs neither the
sibling `board-kit` repo nor an npm step) and ships the static bundle:

```
railway link            # pick the project + the `web` service
deploy/railway/deploy-web.sh
```

Open the web service's domain. You should get the AstroNote sign-in screen pinned to
your Synapse.

---

## 3. Create a test account + verify

Registration is open on this test instance, so create the account straight from
the AstroNote sign-in screen (there's a register path), or from the CLI against
Synapse:

```
! railway run --service synapse register_new_matrix_user \
    -c /data/homeserver.yaml http://localhost:8008
```

Then, in the web app:

- Sign in, send a message, confirm end-to-end encryption sets up.
- Set a **recovery passphrase** when prompted (the passphrase-recovery flow).
- Sign out, sign back in on a fresh session, and confirm you can recover with the
  passphrase and read history. That exercises the feature this deploy is for.

---

## Redeploying

- **Web after a code change:** re-run `deploy/railway/deploy-web.sh` (rebuilds the
  bundle and pushes it).
- **Point the web tier at a different homeserver:** change `HOMESERVER_URL` on the
  `web` service and redeploy — no rebuild needed, it's read at container start.
- **Reset Synapse entirely:** delete the `/data` volume and redeploy `synapse`
  (new signing key + secrets ⇒ all existing accounts/sessions are gone; expected
  for a throwaway).

## Before this is more than a test

- Turn off open registration (`enable_registration: false`; use
  `registration_shared_secret` or SSO).
- Move Synapse to Postgres and run it as the non-root `synapse` user.
- Re-pin the CSP/`connect-src` to the real homeserver origin (already automatic
  via `HOMESERVER_URL`).
