// Settings: account, this browser, signed-in browsers, activity, server.

import { defineCustomElement as defineOption } from '@astrouxds/astro-web-components/components/rux-option.js';
import { defineCustomElement as defineSelect } from '@astrouxds/astro-web-components/components/rux-select.js';
import { type TemplateResult, html, nothing, render } from 'lit-html';
import { ApiError, api, explain } from '../../lib/api';
import { canSignInWith } from '../../lib/config';
import { verifyWithProvider } from '../../lib/oidc';
import { hex, utf8 } from '../../lib/bytes';
import { digest } from '../../lib/crypto/primitives';
import { changePassphrase, forgetThisBrowser, passphraseProblem, refreshHealth, refreshPassphraseSession, replaceRecoveryKey, session, setPrefs } from '../../lib/session';
import { onDevicesChanged, services } from '../services';
import { type ThemeChoice, setTheme, themeChoice } from '../shell';
import { batched, confirm, copy, fail, fmtAgo, fmtFull, openDialog, saveText, toast, valueOf } from '../ui';

defineOption();
defineSelect();

interface Device {
  id: string;
  label: string;
  created: number;
  last_seen: number;
  current: boolean;
}

interface AuditRow {
  n: number;
  ts: number;
  what: string;
  detail: string;
}

const EVENTS: Record<string, string> = {
  account_created: 'Account created',
  account_reprovision_requested: 'Account recovery authorized by an admin',
  identity_reprovisioned: 'New account identity enrolled',
  oidc_linked: 'Organization sign-in linked',
  sign_in: 'Signed in',
  sign_in_failed: 'Sign-in failed',
  passphrase_changed: 'Passphrase changed',
  recovery_key_replaced: 'Recovery key replaced',
  device_added: 'Browser added',
  device_revoked: 'Browser removed',
  file_link_on: 'Share link turned on',
  file_link_off: 'Share link turned off',
};

export function mount(root: HTMLElement): () => void {
  const s = services()!;
  const host = root.querySelector<HTMLElement>('.inner')!;
  host.replaceChildren();
  let alive = true;

  const st = {
    devices: null as Device[] | null,
    audit: null as { rows: AuditRow[]; count: number; intact: boolean } | null,
    form: null as 'passphrase' | 'recovery' | null,
    current: '',
    next: '',
    busy: false,
    error: null as string | null,
    operator: '',
    isAdmin: false,
    legacyHistory: false,
    target: '',
    adminPassphrase: '',
    linkPassphrase: '',
    status: null as Record<string, any> | null,
  };

  const draw = batched(() => {
    if (alive) render(view(), host);
  });

  async function loadDevices(): Promise<void> {
    try {
      const me = await api<{ is_admin: boolean; devices: Device[] }>('GET', '/me');
      st.devices = me.devices;
      st.isAdmin = me.is_admin;
      draw();
    } catch {
      // Shown as unavailable; the rest of the page still works.
    }
  }

  /** Recompute the hash chain, so an edited or missing entry shows. */
  async function loadAudit(): Promise<void> {
    try {
      const res = await api<{ genesis: string; head: string; count: number; entries: { n: number; prev: string; hash: string; body: string }[] }>('GET', '/audit');
      let intact = true;
      let prev: string | null = null;
      const rows: AuditRow[] = [];
      for (const e of res.entries) {
        if (prev !== null && e.prev !== prev) intact = false;
        if (e.n === 0 && e.prev !== res.genesis) intact = false;
        if (hex(digest(utf8(`${e.prev}\n${e.body}`))) !== e.hash) intact = false;
        prev = e.hash;
        const body = JSON.parse(e.body) as { ts: number; kind: string; detail?: Record<string, unknown> };
        const d = body.detail ?? {};
        rows.push({
          n: e.n,
          ts: body.ts,
          what: EVENTS[body.kind] ?? body.kind,
          detail: [d.label, d.method === 'recovery' ? 'with the recovery key' : '', d.via === 'recovery' ? 'after recovery' : ''].filter(Boolean).join(' '),
        });
      }
      if (res.entries.length && prev !== res.head) intact = false;
      st.audit = { rows: rows.reverse(), count: res.count, intact };
      draw();
    } catch {
      // As above.
    }
  }

  function openForm(which: 'passphrase' | 'recovery' | null): void {
    st.form = which;
    st.current = '';
    st.next = '';
    st.error = null;
    draw();
  }

  async function submitPassphrase(): Promise<void> {
    const problem = passphraseProblem(st.next);
    if (problem) {
      st.error = problem;
      return draw();
    }
    st.busy = true;
    st.error = null;
    draw();
    try {
      await changePassphrase(st.current, st.next);
      openForm(null);
      toast('Passphrase changed. Your other browsers stay signed in.', { status: 'normal' });
      void loadAudit();
    } catch (e) {
      st.error = e instanceof ApiError && e.status === 401 ? 'The current passphrase is wrong.' : explain(e);
    } finally {
      st.busy = false;
      draw();
    }
  }

  async function submitRecovery(): Promise<void> {
    st.busy = true;
    st.error = null;
    draw();
    try {
      const key = await replaceRecoveryKey(st.current || undefined);
      openForm(null);
      void loadAudit();
      openDialog(
        (close) => html`
          <span slot="header">Your new recovery key</span>
          <div class="dialog-body" style="user-select:text">
            <p>The old key no longer works. Save this one somewhere safe that is not this device. It is shown only now.</p>
            <div class="keybox big">${key}</div>
            <div class="row-actions">
              <rux-button secondary icon="file-copy" @click=${() => copy(key, 'Recovery key', true)}>Copy</rux-button>
              <rux-button secondary icon="get-app" @click=${() => saveText('astronote-recovery-key.txt', `AstroNote recovery key for ${s.u.me.username}\n\n${key}\n`)}
                >Download</rux-button
              >
            </div>
          </div>
          <div slot="footer" class="dialog-foot"><rux-button @click=${close}>I saved it</rux-button></div>
        `,
      );
    } catch (e) {
      st.error = e instanceof ApiError && e.status === 401 ? 'That passphrase is wrong.' : explain(e);
    } finally {
      st.busy = false;
      draw();
    }
  }

  async function removeDevice(d: Device): Promise<void> {
    if (d.current) {
      const sure = await confirm({
        title: 'Sign out and remove this browser?',
        message: 'Everything AstroNote stored in this browser is erased, including message history. Your account and its data stay on the server.',
        confirm: 'Sign out and erase',
      });
      if (sure) await forgetThisBrowser().catch((e) => fail(explain(e)));
      return;
    }
    const sure = await confirm({
      title: `Remove ${d.label}?`,
      message: 'That browser is signed out and stops receiving messages. This cannot be undone; it can sign in again as a new browser.',
      confirm: 'Remove',
    });
    if (!sure) return;
    try {
      await api('DELETE', `/devices/${d.id}`);
      await loadDevices();
      void loadAudit();
    } catch (e) {
      fail(explain(e));
    }
  }

  async function operator(action: 'status' | 'rotate' | 'seal'): Promise<void> {
    const token = st.operator.trim();
    if (!token) return fail('Enter the operator token first. It was shown when the server was set up.');
    try {
      if (action === 'seal') {
        const sure = await confirm({
          title: 'Seal the server?',
          message: 'The server forgets its key at once. Nobody can sign in or read anything until operators unseal it with their key shares.',
          confirm: 'Seal',
        });
        if (!sure) return;
        await api('POST', '/sys/seal', {}, { token });
        await refreshHealth();
        return;
      }
      if (action === 'rotate') {
        const res = await api('POST', '/sys/rotate', {}, { token });
        toast(`New encryption key in use (term ${res.term}). Older data stays readable.`, { status: 'normal' });
        await refreshHealth();
      }
      st.status = await api('GET', '/sys/status', undefined, { token });
      draw();
    } catch (e) {
      fail(e instanceof ApiError && (e.status === 401 || e.status === 403) ? 'The server did not accept that operator token.' : explain(e));
    }
  }

  async function linkOrganization(): Promise<void> {
    if (st.busy) return;
    st.busy = true;
    try {
      // Open the provider window in the click handler. The endpoint also
      // checks that the application session is fresh.
      const verified = await verifyWithProvider(true, st.linkPassphrase
        ? () => refreshPassphraseSession(st.linkPassphrase) : undefined);
      await api('POST', '/auth/oidc/link', { grant: verified.grant });
      toast('Organization sign-in linked.');
    } catch (e) {
      fail(explain(e));
    } finally {
      st.linkPassphrase = '';
      st.busy = false;
      draw();
    }
  }

  async function startReprovision(): Promise<void> {
    const username = st.target.trim();
    if (st.busy || !username) return;
    if (!(await confirm({
      title: `Re-provision ${username}?`,
      message: 'This revokes all of their sessions and devices. Their replacement identity cannot decrypt old data.',
      confirm: 'Re-provision account',
    }))) return;
    st.busy = true;
    try {
      if (st.adminPassphrase) await refreshPassphraseSession(st.adminPassphrase);
      const result = await api<{ enrollment_code: string; expires: number }>('POST', '/admin/reprovision', { username });
      st.target = '';
      openDialog((close) => html`
        <span slot="header">Enrollment code</span>
        <div class="dialog-body">
          <p>Share this single-use code with ${username} through a trusted channel before ${fmtFull(result.expires)}.</p>
          <div class="keybox selectable">${result.enrollment_code}</div>
        </div>
        <div slot="footer" class="dialog-foot">
          <rux-button secondary @click=${() => copy(result.enrollment_code, 'Enrollment code', true)}>Copy</rux-button>
          <rux-button @click=${close}>Close</rux-button>
        </div>`);
      void loadAudit();
    } catch (e) {
      fail(explain(e));
    } finally {
      st.adminPassphrase = '';
      st.busy = false;
      draw();
    }
  }

  // ---------------------------------------------------------------- view

  const field = (label: string, key: 'current' | 'next', autocomplete: string): TemplateResult =>
    html`<rux-input
      label=${label}
      type="password"
      autocomplete=${autocomplete}
      .value=${st[key]}
      @ruxinput=${(e: Event) => (st[key] = valueOf(e))}
    ></rux-input>`;

  function accountPane(): TemplateResult {
    const me = s.u.me;
    return html`<section class="pane" aria-label="Account">
      <div class="section-title"><h2>Account</h2></div>
      <div class="setting">
        <div class="about"><span>${me.displayName}</span><p>Username: ${me.username}</p></div>
        <rux-button secondary @click=${() => copy(`${me.uid}:${me.accountPub}`, 'Public account identity')}>Copy public identity</rux-button>
      </div>
      ${canSignInWith('passphrase') ? html`<div class="setting ${st.form === 'passphrase' ? 'stacked' : ''}">
        <div class="about">
          <span>Passphrase</span>
          <p>Unlocks your keys in a browser. Changing it does not re-encrypt your data, so it is instant.</p>
        </div>
        ${st.form === 'passphrase'
          ? html`<div class="inline-form">
              ${field('Current passphrase', 'current', 'current-password')} ${field('New passphrase', 'next', 'new-password')}
              ${st.error ? html`<p class="small error-text" role="alert">${st.error}</p>` : nothing}
              <div class="row-actions">
                <rux-button ?disabled=${st.busy} @click=${submitPassphrase}>${st.busy ? 'Changing…' : 'Change passphrase'}</rux-button>
                <rux-button secondary ?disabled=${st.busy} @click=${() => openForm(null)}>Cancel</rux-button>
              </div>
            </div>`
          : html`<rux-button secondary @click=${() => openForm('passphrase')}>Change</rux-button>`}
      </div>` : nothing}
      <div class="setting ${st.form === 'recovery' ? 'stacked' : ''}">
        <div class="about">
          <span>Recovery key</span>
          <p>This key unlocks your data during recovery or organization sign-in. Replace it if the old one may have been seen.</p>
        </div>
        ${st.form === 'recovery'
          ? html`<div class="inline-form">
              ${canSignInWith('passphrase') ? field('Current passphrase (if you need to sign in again)', 'current', 'current-password') : nothing}
              ${st.error ? html`<p class="small error-text" role="alert">${st.error}</p>` : nothing}
              <div class="row-actions">
                <rux-button ?disabled=${st.busy} @click=${submitRecovery}>${st.busy ? 'Creating…' : 'Create a new key'}</rux-button>
                <rux-button secondary ?disabled=${st.busy} @click=${() => openForm(null)}>Cancel</rux-button>
              </div>
            </div>`
          : html`<rux-button secondary @click=${() => openForm('recovery')}>Replace</rux-button>`}
      </div>
      ${canSignInWith('oidc') ? html`
        <div class="setting stacked">
          <div class="about"><span>Organization sign-in</span><p>Link an organization identity to this account. Your recovery key unlocks it after organization sign-in.</p></div>
          ${canSignInWith('passphrase') ? html`
            <rux-input label="Current passphrase" type="password" .value=${st.linkPassphrase}
              @ruxinput=${(e: Event) => (st.linkPassphrase = valueOf(e))}></rux-input>
          ` : nothing}
          <rux-button secondary ?disabled=${st.busy} @click=${linkOrganization}>Link organization sign-in</rux-button>
        </div>
      ` : nothing}
    </section>`;
  }

  async function discardLegacyHistory(): Promise<void> {
    if (!(await confirm({
      title: 'Delete old browser history?',
      message: 'These conversations may exist only on this browser. This permanently deletes the older local copy.',
      confirm: 'Delete old history',
    }))) return;
    try {
      await s.u.local.discardLegacyHistory();
      st.legacyHistory = false;
      draw();
      toast('Old browser history deleted.');
    } catch (e) {
      fail(explain(e));
    }
  }

  function browserPane(): TemplateResult {
    const prefs = session.prefs;
    return html`<section class="pane" aria-label="This browser">
      <div class="section-title"><h2>This browser</h2></div>
      ${st.legacyHistory ? html`
        <div class="setting">
          <div class="about"><span>Old browser history</span><p>This browser has conversations saved by an older version. New conversations are held in memory.</p></div>
          <rux-button secondary @click=${discardLegacyHistory}>Delete old history</rux-button>
        </div>` : nothing}
      <div class="setting">
        <div class="about"><span>Lock when idle</span><p>Drops the keys after this long without a click or key press.</p></div>
        <rux-select
          aria-label="Lock when idle"
          size="small"
          .value=${String(prefs.autoLockMinutes)}
          @ruxchange=${(e: Event) => void setPrefs({ autoLockMinutes: Number(valueOf(e)) })}
        >
          <rux-option label="After 5 minutes" value="5"></rux-option>
          <rux-option label="After 15 minutes" value="15"></rux-option>
          <rux-option label="After 30 minutes" value="30"></rux-option>
          <rux-option label="After 1 hour" value="60"></rux-option>
          <rux-option label="Never" value="0"></rux-option>
        </rux-select>
      </div>
      <div class="setting">
        <div class="about"><span>Appearance</span><p>Astro's dark theme is made for long sessions; light suits bright rooms.</p></div>
        <rux-select aria-label="Appearance" size="small" .value=${themeChoice()} @ruxchange=${(e: Event) => setTheme(valueOf(e) as ThemeChoice)}>
          <rux-option label="Match the system" value="system"></rux-option>
          <rux-option label="Dark" value="dark"></rux-option>
          <rux-option label="Light" value="light"></rux-option>
        </rux-select>
      </div>
    </section>`;
  }

  function devicesPane(): TemplateResult {
    return html`<section class="pane" aria-label="Signed-in browsers">
      <div class="section-title">
        <h2>Signed-in browsers</h2>
        <span class="small muted">Each one has its own keys and receives its own copy of every message</span>
      </div>
      ${st.devices
        ? st.devices.map(
            (d) =>
              html`<div class="setting">
                <div class="about">
                  <span>${d.label}${d.current ? ' · this browser' : ''}</span>
                  <p>Added ${fmtFull(d.created)} · last used ${fmtAgo(d.last_seen)}</p>
                </div>
                <rux-button secondary size="small" @click=${() => removeDevice(d)}>${d.current ? 'Sign out and erase' : 'Remove'}</rux-button>
              </div>`,
          )
        : html`<div class="skel-row"><span class="skel"></span><span class="skel"></span></div>`}
    </section>`;
  }

  function auditPane(): TemplateResult {
    const a = st.audit;
    return html`<section class="pane" aria-label="Activity">
      <div class="section-title">
        <h2>Activity</h2>
        ${a
          ? a.intact
            ? html`<span class="small muted">${a.count} entries · hash chain checked in this browser</span>`
            : html`<span class="small error-text">The log's hash chain is broken: entries were changed or removed on the server.</span>`
          : nothing}
      </div>
      ${a
        ? html`<div class="log-wrap">
            <table class="log">
              <thead>
                <tr><th>When</th><th>Event</th><th>Detail</th></tr>
              </thead>
              <tbody>
                ${a.rows.map((r) => html`<tr><td>${fmtFull(r.ts)}</td><td>${r.what}</td><td>${r.detail}</td></tr>`)}
              </tbody>
            </table>
          </div>`
        : html`<div class="skel-row"><span class="skel"></span><span class="skel"></span></div>`}
    </section>`;
  }

  function serverPane(): TemplateResult {
    const h = session.health;
    const seal = h?.seal;
    const stat = st.status;
    return html`<section class="pane" aria-label="Server">
      <div class="section-title">
        <h2>Server</h2>
        <span class="small muted">Stores only ciphertext, and encrypts that again with a key it holds only while unsealed</span>
      </div>
      <dl class="facts">
        <div><dt>Version</dt><dd>${h?.version ?? 'Unknown'}</dd></div>
        <div><dt>State</dt><dd>${h ? (h.sealed ? 'Sealed' : 'Unsealed') : 'Unreachable'}${h?.dev ? ' · development mode' : ''}</dd></div>
        <div><dt>Unseal key</dt><dd>${seal ? (seal.shares > 1 ? `${seal.threshold} of ${seal.shares} shares` : 'One key') : 'Unknown'}</dd></div>
        <div><dt>Encryption key term</dt><dd>${h?.term ?? 'Unknown'}</dd></div>
        ${stat
          ? html`<div><dt>Accounts</dt><dd>${stat.counts.users}</dd></div>
              <div><dt>Live connections</dt><dd>${stat.connections}</dd></div>
              <div><dt>Queued messages</dt><dd>${stat.counts.queued_messages}</dd></div>
              <div><dt>Encryptions since unseal</dt><dd>${stat.encryptions_since_unseal}</dd></div>`
          : nothing}
      </dl>
      <div class="setting stacked">
        <div class="about">
          <span>Operator actions</span>
          <p>These need the operator token from server setup. It is used for the request and not stored.</p>
        </div>
        <div class="inline-form">
          <rux-input
            label="Operator token"
            type="password"
            autocomplete="off"
            .value=${st.operator}
            @ruxinput=${(e: Event) => (st.operator = valueOf(e))}
          ></rux-input>
          <div class="row-actions">
            <rux-button secondary @click=${() => operator('status')}>Show status</rux-button>
            <rux-button secondary @click=${() => operator('rotate')}>Rotate encryption key</rux-button>
            <rux-button secondary @click=${() => operator('seal')}>Seal the server</rux-button>
          </div>
        </div>
      </div>
    </section>`;
  }

  function adminPane(): TemplateResult | typeof nothing {
    if (!st.isAdmin) return nothing;
    return html`<section class="pane" aria-label="Account administration">
      <div class="section-title"><h2>Account administration</h2></div>
      <div class="setting stacked">
        <div class="about"><span>Re-provision an account</span><p>Use a fresh sign-in to authorize the user to create a replacement identity.</p></div>
        <rux-input label="Username" .value=${st.target} @ruxinput=${(e: Event) => (st.target = valueOf(e))}></rux-input>
        ${canSignInWith('passphrase') ? html`
          <rux-input label="Your passphrase (if you need to sign in again)" type="password" .value=${st.adminPassphrase}
            @ruxinput=${(e: Event) => (st.adminPassphrase = valueOf(e))}></rux-input>` : nothing}
        <rux-button secondary ?disabled=${st.busy} @click=${startReprovision}>Re-provision account</rux-button>
      </div>
    </section>`;
  }

  function view(): TemplateResult {
    return html`<div class="page-head"><h1>Settings</h1></div>
      ${accountPane()} ${browserPane()} ${devicesPane()} ${adminPane()} ${auditPane()} ${serverPane()}`;
  }

  const stop = [onDevicesChanged(() => void loadDevices())];
  render(view(), host);
  void loadDevices();
  void loadAudit();
  void s.u.local.hasLegacyHistory().then((exists) => { st.legacyHistory = exists; draw(); }).catch(() => {});
  void refreshHealth().then(draw);

  return () => {
    alive = false;
    for (const fn of stop) fn();
    render(nothing, host);
  };
}
