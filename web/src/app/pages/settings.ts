// Settings: account, this browser, signed-in browsers, activity, server.

import { defineCustomElement as defineOption } from '@astrouxds/astro-web-components/components/rux-option.js';
import { defineCustomElement as defineSelect } from '@astrouxds/astro-web-components/components/rux-select.js';
import { defineCustomElement as defineSwitch } from '@astrouxds/astro-web-components/components/rux-switch.js';
import { type TemplateResult, html, nothing, render } from 'lit-html';
import { ApiError, type DeviceInfo, client, explain, passphraseStrength } from '../../client';
import { type ThemeChoice, setTheme, themeChoice } from '../shell';
import { batched, confirm, copy, fail, fmtAgo, fmtFull, openDialog, saveText, toast, valueOf } from '../ui';

defineOption();
defineSelect();
defineSwitch();

interface AuditRow {
  n: number;
  ts: number;
  what: string;
  detail: string;
}

const EVENTS: Record<string, string> = {
  account_created: 'Account created',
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
  const { me } = client.account!;
  const { identity, server } = client;
  const host = root.querySelector<HTMLElement>('.inner')!;
  host.replaceChildren();
  let alive = true;

  const st = {
    devices: null as DeviceInfo[] | null,
    audit: null as { rows: AuditRow[]; count: number; intact: boolean } | null,
    form: null as 'passphrase' | 'recovery' | null,
    current: '',
    next: '',
    busy: false,
    error: null as string | null,
    operator: '',
    status: null as Awaited<ReturnType<typeof server.status>> | null,
  };

  const draw = batched(() => {
    if (alive) render(view(), host);
  });

  async function loadDevices(): Promise<void> {
    try {
      st.devices = await identity.devices();
      draw();
    } catch {
      // Shown as unavailable; the rest of the page still works.
    }
  }

  async function loadAudit(): Promise<void> {
    try {
      const log = await client.identity.activity();
      const rows = log.entries.map(({ n, ts, kind, detail: d }) => ({
        n,
        ts,
        what: EVENTS[kind] ?? kind,
        detail: [d.label, d.method === 'recovery' ? 'with the recovery key' : '', d.via === 'recovery' ? 'after recovery' : ''].filter(Boolean).join(' '),
      }));
      st.audit = { rows, count: log.count, intact: log.intact };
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
    if (passphraseStrength(st.next).score < 2) {
      st.error = 'The new passphrase needs at least 10 characters.';
      return draw();
    }
    st.busy = true;
    st.error = null;
    draw();
    try {
      await identity.changePassphrase(st.current, st.next);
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
      const key = await identity.replaceRecoveryKey(st.current);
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
              <rux-button secondary icon="get-app" @click=${() => saveText('astronote-recovery-key.txt', `AstroNote recovery key for ${me.username}\n\n${key}\n`)}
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

  async function removeDevice(d: DeviceInfo): Promise<void> {
    if (d.current) {
      const sure = await confirm({
        title: 'Sign out and remove this browser?',
        message: 'Everything AstroNote stored in this browser is erased, including message history. Your account and its data stay on the server.',
        confirm: 'Sign out and erase',
      });
      if (sure) await identity.forgetThisBrowser().catch((e) => fail(explain(e)));
      return;
    }
    const sure = await confirm({
      title: `Remove ${d.label}?`,
      message: 'That browser is signed out and stops receiving messages. This cannot be undone; it can sign in again as a new browser.',
      confirm: 'Remove',
    });
    if (!sure) return;
    try {
      await identity.removeDevice(d.id);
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
        await server.seal(token);
        await identity.refreshHealth();
        return;
      }
      if (action === 'rotate') {
        const res = await server.rotate(token);
        toast(`New encryption key in use (term ${res.term}). Older data stays readable.`, { status: 'normal' });
        await identity.refreshHealth();
      }
      st.status = await server.status(token);
      draw();
    } catch (e) {
      fail(e instanceof ApiError && (e.status === 401 || e.status === 403) ? 'The server did not accept that operator token.' : explain(e));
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
    return html`<section class="pane" aria-label="Account">
      <div class="section-title"><h2>Account</h2></div>
      <div class="setting">
        <div class="about"><span>${me.displayName}</span><p>Username: ${me.username}</p></div>
      </div>
      <div class="setting ${st.form === 'passphrase' ? 'stacked' : ''}">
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
      </div>
      <div class="setting ${st.form === 'recovery' ? 'stacked' : ''}">
        <div class="about">
          <span>Recovery key</span>
          <p>The only way back in if you forget the passphrase. Replace it if the old one may have been seen.</p>
        </div>
        ${st.form === 'recovery'
          ? html`<div class="inline-form">
              ${field('Passphrase', 'current', 'current-password')}
              ${st.error ? html`<p class="small error-text" role="alert">${st.error}</p>` : nothing}
              <div class="row-actions">
                <rux-button ?disabled=${st.busy} @click=${submitRecovery}>${st.busy ? 'Creating…' : 'Create a new key'}</rux-button>
                <rux-button secondary ?disabled=${st.busy} @click=${() => openForm(null)}>Cancel</rux-button>
              </div>
            </div>`
          : html`<rux-button secondary @click=${() => openForm('recovery')}>Replace</rux-button>`}
      </div>
    </section>`;
  }

  function browserPane(): TemplateResult {
    const prefs = identity.prefs;
    return html`<section class="pane" aria-label="This browser">
      <div class="section-title"><h2>This browser</h2></div>
      <div class="setting">
        <div class="about">
          <span>Stay unlocked after a reload</span>
          <p>Keeps a key the page can use but cannot read out. Turn it off on a shared computer.</p>
        </div>
        <rux-switch
          aria-label="Stay unlocked after a reload"
          ?checked=${prefs.stayUnlocked}
          @ruxchange=${(e: Event) => void identity.setPrefs({ stayUnlocked: (e.target as HTMLInputElement).checked })}
        ></rux-switch>
      </div>
      <div class="setting">
        <div class="about"><span>Lock when idle</span><p>Drops the keys after this long without a click or key press.</p></div>
        <rux-select
          aria-label="Lock when idle"
          size="small"
          .value=${String(prefs.autoLockMinutes)}
          @ruxchange=${(e: Event) => void identity.setPrefs({ autoLockMinutes: Number(valueOf(e)) })}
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
                  <p>Added ${fmtFull(d.created)} · last used ${fmtAgo(d.lastSeen)}</p>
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
    const h = identity.health;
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

  function view(): TemplateResult {
    return html`<div class="page-head"><h1>Settings</h1></div>
      ${accountPane()} ${browserPane()} ${devicesPane()} ${auditPane()} ${serverPane()}`;
  }

  const stop = [client.on('devices', () => void loadDevices())];
  render(view(), host);
  void loadDevices();
  void loadAudit();
  void identity.refreshHealth().then(draw);

  return () => {
    alive = false;
    for (const fn of stop) fn();
    render(nothing, host);
  };
}
