// Everything shown before an account is unlocked: server setup, unsealing,
// sign-in, account creation and recovery.

import { type TemplateResult, html, nothing, render } from 'lit-html';
import { ifDefined } from 'lit-html/directives/if-defined.js';
import { ApiError, api, explain } from '../lib/api';
import { canSignInWith } from '../lib/config';
import { verifyWithProvider, type OidcGrant } from '../lib/oidc';
import { warmKdf } from '../lib/crypto/keys';
import { CryptoError } from '../lib/crypto/primitives';
import {
  TooManyDevices,
  passphraseProblem,
  passphraseStrength,
  recover,
  refreshHealth,
  session,
  signIn,
  signInWithOidc,
  prepareSignUp,
  usernameProblem,
} from '../lib/session';
import { copy, fmtAgo, focusField, onEnter, saveText, segments, valueOf } from './ui';

type Mode = 'signin' | 'signup' | 'recover' | 'oidc';

interface InitResult {
  shares: string[];
  threshold: number;
  token: string;
}

const PRESETS = [
  { label: '1 key', shares: 1, threshold: 1, about: 'One person holds the whole key. Simplest, and a single point of failure.' },
  { label: '3 shares, 2 needed', shares: 3, threshold: 2, about: 'Any two of three people can unseal. One share can be lost.' },
  { label: '5 shares, 3 needed', shares: 5, threshold: 3, about: 'Any three of five people can unseal. Two shares can be lost.' },
];

const state = {
  mode: 'signin' as Mode,
  modeChosen: false,
  busy: null as string | null,
  error: null as string | null,
  errors: {} as Record<string, string | undefined>,
  username: '',
  displayName: '',
  passphrase: '',
  recoveryKey: '',
  enrollmentCode: '',
  oidc: null as OidcGrant | null,
  reprovision: false,
  /** Keep the prepared keys in memory until the person saves the recovery key. */
  newKey: null as string | null,
  enroll: null as (() => Promise<void>) | null,
  keySaved: false,
  devices: null as TooManyDevices | null,
  preset: PRESETS[2].label,
  init: null as InitResult | null,
  initSaved: false,
  share: '',
  focus: true,
};

let root: HTMLElement;
let changed: () => void = () => {};
let poll: ReturnType<typeof setInterval> | null = null;
let seenPhase = '';
let cleared = false;

/** True while a screen must stay up although the account is already unlocked. */
export const gateHolds = (): boolean => state.newKey !== null;

export function initGate(el: HTMLElement, onChange: () => void): void {
  root = el;
  changed = onChange;
}

function update(): void {
  renderGate();
  changed();
}

function setMode(mode: Mode): void {
  state.mode = mode;
  state.oidc = null;
  state.reprovision = false;
  state.enrollmentCode = '';
  state.modeChosen = true;
  state.error = null;
  state.errors = {};
  state.passphrase = '';
  state.focus = true;
  update();
}

function describe(e: unknown, mode: Mode): string {
  if (e instanceof ApiError && e.status === 401) {
    if (mode === 'oidc') return 'The recovery key or organization sign-in could not be verified. Start organization sign-in again.';
    return mode === 'recover' ? 'That recovery key does not belong to this username.' : 'Wrong username or passphrase.';
  }
  if (e instanceof ApiError && e.code === 'username_taken') return 'That username is taken. If it is yours, sign in instead.';
  if (e instanceof CryptoError) return e.message;
  return explain(e);
}

async function run(label: string, mode: Mode, job: () => Promise<void>): Promise<void> {
  if (state.busy) return;
  state.busy = label;
  state.error = null;
  update();
  try {
    await job();
    state.passphrase = '';
    state.recoveryKey = '';
  } catch (e) {
    if (e instanceof TooManyDevices) state.devices = e;
    else state.error = describe(e, mode);
  } finally {
    state.busy = null;
    update();
  }
}

function submitSignIn(): void {
  state.errors = {
    username: state.username.trim() ? undefined : 'Enter your username.',
    passphrase: state.passphrase ? undefined : 'Enter your passphrase.',
  };
  if (state.errors.username || state.errors.passphrase) return update();
  void run('Unlocking…', 'signin', () => signIn(state.username, state.passphrase));
}

function submitSignUp(): void {
  state.errors = {
    username: usernameProblem(state.username) ?? undefined,
    passphrase: canSignInWith('passphrase') ? passphraseProblem(state.passphrase) ?? undefined : undefined,
  };
  if (state.reprovision && !state.enrollmentCode.trim()) state.errors.enrollmentCode = 'Enter the code from your admin.';
  if (Object.values(state.errors).some(Boolean)) return update();
  if (!canSignInWith('passphrase') && !state.oidc) return;
  void run('Creating your keys…', 'signup', async () => {
    const { recoveryKey, enroll } = await prepareSignUp({
      username: state.username,
      displayName: state.displayName,
      passphrase: canSignInWith('passphrase') ? state.passphrase : undefined,
      oidcGrant: state.oidc?.grant,
      enrollmentCode: state.reprovision ? state.enrollmentCode.trim() : undefined,
    });
    state.oidc = null;
    state.enrollmentCode = '';
    state.newKey = recoveryKey;
    state.enroll = enroll;
    state.keySaved = false;
  });
}

function submitRecover(): void {
  state.errors = {
    username: state.username.trim() ? undefined : 'Enter your username.',
    recoveryKey: state.recoveryKey.replace(/[^a-z0-9]/gi, '').length >= 32 ? undefined : 'A recovery key has 8 groups of 4 characters.',
    passphrase: passphraseProblem(state.passphrase) ?? undefined,
  };
  if (Object.values(state.errors).some(Boolean)) return update();
  void run('Recovering…', 'recover', () => recover(state.username, state.recoveryKey, state.passphrase));
}

function startOidc(): void {
  const reprovision = state.reprovision;
  void run('Waiting for your organization…', 'oidc', async () => {
    const verified = await verifyWithProvider();
    state.oidc = verified;
    if (verified.username) state.username = verified.username;
    state.mode = verified.username && !reprovision ? 'oidc' : 'signup';
    state.modeChosen = true;
    state.focus = true;
  });
}

function submitOidc(): void {
  const verified = state.oidc;
  if (!verified?.username || !state.recoveryKey.trim()) return;
  void run('Unlocking…', 'oidc', async () => {
    await signInWithOidc(verified.username!, state.recoveryKey, verified.grant);
    state.oidc = null;
    state.mode = 'signin';
  });
}

function beginReprovision(): void {
  setMode('signup');
  state.reprovision = true;
  update();
}

// ----------------------------------------------------------------- views

const errorBox = (text: string | null): TemplateResult | typeof nothing =>
  text
    ? html`<div class="callout critical" role="alert"><rux-status status="critical"></rux-status><span>${text}</span></div>`
    : nothing;

function meter(): TemplateResult | typeof nothing {
  if (!state.passphrase) return nothing;
  const s = passphraseStrength(state.passphrase);
  return html`<div>
    <div class="meter" data-score=${s.score}><i></i><i></i><i></i><i></i></div>
    <p class="small muted" style="margin-top:.375rem">${s.hint}</p>
  </div>`;
}

function usernameField(autocomplete: string, help?: string): TemplateResult {
  return html`<rux-input
    label="Username"
    name="username"
    autocomplete=${autocomplete}
    spellcheck="false"
    .value=${state.username}
    ?invalid=${!!state.errors.username}
    error-text=${ifDefined(state.errors.username)}
    help-text=${ifDefined(help)}
    data-focus=${state.username ? 'no' : 'yes'}
    @ruxinput=${(e: Event) => (state.username = valueOf(e))}
  ></rux-input>`;
}

function passphraseField(label: string, autocomplete: string, strength: boolean): TemplateResult {
  return html`<div>
    <rux-input
      label=${label}
      name="passphrase"
      type="password"
      autocomplete=${autocomplete}
      .value=${state.passphrase}
      ?invalid=${!!state.errors.passphrase}
      error-text=${ifDefined(state.errors.passphrase)}
      data-focus=${state.username && !state.passphrase ? 'yes' : 'no'}
      @ruxinput=${(e: Event) => {
        state.passphrase = valueOf(e);
        if (strength) renderGate();
      }}
    ></rux-input>
    ${strength ? meter() : nothing}
  </div>`;
}

function modeSwitch(): TemplateResult {
  return html`<rux-segmented-button
    .data=${segments(['Sign in', 'Create account'], state.mode === 'signup' ? 'Create account' : 'Sign in')}
    @ruxchange=${(e: CustomEvent) => setMode(e.detail === 'Create account' ? 'signup' : 'signin')}
  ></rux-segmented-button>`;
}

function signInView(): TemplateResult {
  const known = session.remembered;
  return html`<div class="gate-card">
    <header>
      <h1>${known ? `Welcome back, ${known.displayName}` : 'Sign in to AstroNote'}</h1>
      <p class="muted">Unlock your keys to decrypt your data in this browser.</p>
    </header>
    ${session.notice ? html`<div class="callout"><rux-status status="standby"></rux-status><span>${session.notice}</span></div>` : nothing}
    ${canSignInWith('passphrase') ? html`
      ${modeSwitch()}
      <form class="stack" @submit=${(e: Event) => e.preventDefault()} @keydown=${onEnter(submitSignIn)}>
        ${usernameField('username')} ${passphraseField('Passphrase', 'current-password', false)}
        <rux-button class="block" ?disabled=${!!state.busy} @click=${submitSignIn}>Unlock</rux-button>
      </form>
      <button type="button" class="linkish" @click=${() => setMode('recover')}>Forgot your passphrase?</button>
    ` : nothing}
    ${canSignInWith('oidc') ? oidcButton() : nothing}
    ${errorBox(state.error)}
    <button type="button" class="linkish" @click=${beginReprovision}>I have an enrollment code</button>
    ${devNote()}
  </div>`;
}

function oidcButton(): TemplateResult {
  return html`<rux-button ?disabled=${!!state.busy} @click=${startOidc}>
    ${state.busy ?? 'Sign in with your organization'}
  </rux-button>`;
}

function oidcUnlockView(): TemplateResult {
  return html`<div class="gate-card">
    <h1>Unlock your account</h1>
    <p class="muted">Enter the recovery key for ${state.oidc?.username}.</p>
    <rux-input label="Recovery key" type="password" autocomplete="off" .value=${state.recoveryKey}
      @ruxinput=${(e: Event) => (state.recoveryKey = valueOf(e))}
      @keydown=${onEnter(submitOidc)}></rux-input>
    ${errorBox(state.error)}
    <rux-button ?disabled=${!!state.busy} @click=${submitOidc}>${state.busy ?? 'Unlock'}</rux-button>
    <button type="button" class="linkish" @click=${() => setMode('signin')}>Back to sign in</button>
    ${oidcButton()}
  </div>`;
}

function signUpView(): TemplateResult {
  const passphrase = canSignInWith('passphrase');
  const enrolled = passphrase || !!state.oidc;
  return html`<div class="gate-card">
    <header>
      <h1>${state.reprovision ? 'Set up your replacement identity' : 'Create your account'}</h1>
      <p class="muted">${state.reprovision ? 'Use the enrollment code from your administrator to create new encryption keys.' : 'Your browser encrypts your data before sending it.'}</p>
    </header>
    ${enrolled ? html`
      <form class="stack" @submit=${(e: Event) => e.preventDefault()} @keydown=${onEnter(submitSignUp)}>
        ${usernameField('username', 'People use this to find you.')}
        ${state.reprovision ? html`
          <rux-input label="Enrollment code" type="password" autocomplete="off"
            ?invalid=${!!state.errors.enrollmentCode}
            error-text=${ifDefined(state.errors.enrollmentCode)}
            .value=${state.enrollmentCode}
            @ruxinput=${(e: Event) => (state.enrollmentCode = valueOf(e))}></rux-input>
        ` : html`
          <rux-input label="Name" autocomplete="name" placeholder="Optional" .value=${state.displayName}
            @ruxinput=${(e: Event) => (state.displayName = valueOf(e))}></rux-input>
        `}
        ${passphrase ? passphraseField('Passphrase', 'new-password', true) : nothing}
        <rux-button ?disabled=${!!state.busy} @click=${submitSignUp}>
          ${state.busy ?? (state.reprovision ? 'Create new identity' : 'Create account')}
        </rux-button>
      </form>
    ` : oidcButton()}
    ${errorBox(state.error)}
    <button type="button" class="linkish" @click=${() => setMode('signin')}>Back to sign in</button>
    ${devNote()}
  </div>`;
}

function recoverView(): TemplateResult {
  return html`<div class="gate-card">
    <header>
      <h1>Recover your account</h1>
      <p class="muted">Enter the recovery key you saved when you created the account, then choose a new passphrase. Nothing stored is lost.</p>
    </header>
    <form class="stack" @submit=${(e: Event) => e.preventDefault()} @keydown=${onEnter(submitRecover)}>
      ${usernameField('username')}
      <rux-input
        label="Recovery key"
        name="recovery-key"
        class="mono"
        autocomplete="off"
        spellcheck="false"
        placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
        .value=${state.recoveryKey}
        ?invalid=${!!state.errors.recoveryKey}
        error-text=${ifDefined(state.errors.recoveryKey)}
        @ruxinput=${(e: Event) => (state.recoveryKey = valueOf(e))}
      ></rux-input>
      ${passphraseField('New passphrase', 'new-password', true)} ${errorBox(state.error)}
      <rux-button class="block" ?disabled=${!!state.busy} @click=${submitRecover}>${state.busy ?? 'Recover and unlock'}</rux-button>
    </form>
    <div class="gate-foot">
      <button type="button" class="linkish" @click=${() => setMode('signin')}>Back to sign in</button>
    </div>
  </div>`;
}

function devNote(): TemplateResult | typeof nothing {
  if (!session.health?.dev) return nothing;
  return html`<p class="small muted">
    This server runs in development mode: it unsealed itself with a key stored next to its data. Do not keep real secrets on it.
  </p>`;
}

function newKeyView(key: string): TemplateResult {
  const done = () => run('Creating your account…', 'signup', async () => {
    if (!state.keySaved || !state.enroll) return;
    await state.enroll();
    state.enroll = null;
    state.newKey = null;
    state.mode = 'signin';
  });
  const cancel = () => {
    state.enroll = null;
    state.newKey = null;
    setMode('signin');
  };
  return html`<div class="gate-card wide">
    <header>
      <h1>Save your recovery key</h1>
      <p class="muted">
        Save this key before creating your account. You need it for account recovery or after organization sign-in.
      </p>
    </header>
    <div class="keybox big" aria-label="Recovery key">${key}</div>
    <div class="row-actions">
      <rux-button secondary icon="file-copy" @click=${() => copy(key, 'Recovery key', true)}>Copy</rux-button>
      <rux-button
        secondary
        icon="get-app"
        @click=${() =>
          saveText(
            'astronote-recovery-key.txt',
            `AstroNote recovery key for ${state.username || 'your account'}\n\n${key}\n\nKeep this key private. It can unlock your account data.\nKeep it offline.\n`,
          )}
        >Download</rux-button
      >
    </div>
    <rux-checkbox
      ?checked=${state.keySaved}
      @ruxchange=${(e: Event) => {
        state.keySaved = (e.target as HTMLInputElement).checked;
        renderGate();
      }}
      >I saved my recovery key</rux-checkbox
    >
    ${errorBox(state.error)}
    <rux-button class="block" ?disabled=${!state.keySaved || !!state.busy} @click=${done}>${state.busy ?? 'Create account'}</rux-button>
    <button type="button" class="linkish" ?disabled=${!!state.busy} @click=${cancel}>Cancel</button>
  </div>`;
}

function devicesView(err: TooManyDevices): TemplateResult {
  const remove = (id: string) =>
    run('Signing in…', 'signin', async () => {
      await err.retry(id);
      state.devices = null;
    });
  return html`<div class="gate-card wide">
    <header>
      <h1>Remove a browser to sign in here</h1>
      <p class="muted">
        This account is already open in ${err.devices.length} browsers, the most the server allows. The one you remove is
        signed out and stops receiving messages.
      </p>
    </header>
    ${errorBox(state.error)}
    <ul class="share-list">
      ${[...err.devices]
        .sort((a, b) => a.last_seen - b.last_seen)
        .map(
          (d) =>
            html`<li style="grid-template-columns:minmax(0,1fr) auto">
              <span class="ellipsis">${d.label} <span class="muted small">· last used ${fmtAgo(d.last_seen)}</span></span>
              <rux-button secondary size="small" ?disabled=${!!state.busy} @click=${() => remove(d.id)}>Remove and sign in</rux-button>
            </li>`,
        )}
    </ul>
    <div class="gate-foot">
      <button
        type="button"
        class="linkish"
        @click=${() => {
          state.devices = null;
          update();
        }}
      >
        Cancel
      </button>
    </div>
  </div>`;
}

// -------------------------------------------------- server set-up & seal

async function initialise(): Promise<void> {
  const preset = PRESETS.find((p) => p.label === state.preset) ?? PRESETS[2];
  state.busy = 'Creating the key…';
  state.error = null;
  update();
  try {
    const res = await api('POST', '/sys/init', { shares: preset.shares, threshold: preset.threshold }, { token: null });
    state.init = { shares: res.shares, threshold: res.threshold, token: res.operator_token };
    state.initSaved = false;
  } catch (e) {
    state.error = explain(e);
    // Somebody else may have set the server up a moment ago.
    await refreshHealth();
  } finally {
    state.busy = null;
    update();
  }
}

async function unsealWith(shares: string[]): Promise<void> {
  state.busy = 'Unsealing…';
  state.error = null;
  update();
  try {
    for (const share of shares) {
      const res = await api('POST', '/sys/unseal', { share: share.trim() }, { token: null });
      if (!res.sealed) break;
    }
    state.init = null;
    state.share = '';
  } catch (e) {
    state.error = e instanceof ApiError && e.status === 400 ? 'That is not a valid key share for this server.' : explain(e);
  } finally {
    state.busy = null;
    await refreshHealth();
    update();
  }
}

function setupView(): TemplateResult {
  const preset = PRESETS.find((p) => p.label === state.preset) ?? PRESETS[2];
  return html`<div class="gate-card wide">
    <header>
      <h1>Set up this server</h1>
      <p class="muted">
        This server has no encryption key yet. Setup creates the key that protects everything stored here and hands it to
        you in shares. The server keeps none of them, so after a restart it stays sealed until enough shares are entered.
      </p>
    </header>
    <div class="stack">
      <rux-segmented-button
        .data=${segments(PRESETS.map((p) => p.label), state.preset)}
        @ruxchange=${(e: CustomEvent) => {
          state.preset = e.detail;
          renderGate();
        }}
      ></rux-segmented-button>
      <p class="small muted">${preset.about}</p>
    </div>
    ${errorBox(state.error)}
    <rux-button class="block" ?disabled=${!!state.busy} @click=${initialise}>${state.busy ?? 'Create the key'}</rux-button>
  </div>`;
}

function initResultView(r: InitResult): TemplateResult {
  const text = [
    'AstroNote server keys',
    '',
    `Unseal key shares (${r.threshold} of ${r.shares.length} needed):`,
    ...r.shares.map((s, i) => `  ${i + 1}. ${s}`),
    '',
    'Operator token (seals the server and rotates its encryption key):',
    `  ${r.token}`,
    '',
    'Give each share to a different person. Anyone holding enough shares can unseal the server.',
    '',
  ].join('\n');
  return html`<div class="gate-card wide">
    <header>
      <h1>Store these keys now</h1>
      <p class="muted">
        They are shown once and cannot be shown again. ${r.shares.length > 1
          ? `Give each share to a different person: any ${r.threshold} of them unseal the server.`
          : 'Whoever holds this key can unseal the server.'}
      </p>
    </header>
    <div class="stack">
      <h3>${r.shares.length > 1 ? 'Unseal key shares' : 'Unseal key'}</h3>
      <ul class="share-list">
        ${r.shares.map(
          (s, i) =>
            html`<li>
              <span class="muted small">${i + 1}</span><code>${s}</code>
              <rux-button icon-only borderless icon="file-copy" title="Copy share ${i + 1}" @click=${() => copy(s, `Share ${i + 1}`, true)}
                >Copy share ${i + 1}</rux-button
              >
            </li>`,
        )}
      </ul>
    </div>
    <div class="stack">
      <h3>Operator token</h3>
      <ul class="share-list">
        <li>
          <span></span><code>${r.token}</code>
          <rux-button icon-only borderless icon="file-copy" title="Copy operator token" @click=${() => copy(r.token, 'Operator token', true)}
            >Copy operator token</rux-button
          >
        </li>
      </ul>
      <p class="small muted">Needed in Settings to seal the server or rotate its encryption key.</p>
    </div>
    <div class="row-actions">
      <rux-button secondary icon="get-app" @click=${() => saveText('astronote-server-keys.txt', text)}>Download as a file</rux-button>
    </div>
    ${errorBox(state.error)}
    <rux-checkbox
      ?checked=${state.initSaved}
      @ruxchange=${(e: Event) => {
        state.initSaved = (e.target as HTMLInputElement).checked;
        renderGate();
      }}
      >I stored the ${r.shares.length > 1 ? 'shares' : 'key'} and the operator token</rux-checkbox
    >
    <rux-button class="block" ?disabled=${!state.initSaved || !!state.busy} @click=${() => unsealWith(r.shares.slice(0, r.threshold))}
      >${state.busy ?? 'Unseal and continue'}</rux-button
    >
  </div>`;
}

function sealedView(): TemplateResult {
  const seal = session.health?.seal;
  const threshold = seal?.threshold ?? 1;
  const progress = seal?.progress ?? 0;
  const add = () => {
    if (!state.share.trim()) {
      state.error = 'Paste a key share first.';
      return update();
    }
    void unsealWith([state.share]);
  };
  const reset = async () => {
    await api('POST', '/sys/unseal', { reset: true }, { token: null }).catch(() => {});
    await refreshHealth();
  };
  return html`<div class="gate-card">
    <header>
      <h1>This server is sealed</h1>
      <p class="muted">
        Everything on it is encrypted with a key the server does not hold right now.
        ${threshold > 1 ? `Enter ${threshold} key shares to unseal it.` : 'Enter the unseal key to open it.'}
      </p>
    </header>
    ${threshold > 1
      ? html`<div class="stack" style="gap:.5rem">
          <rux-progress .value=${progress} .max=${threshold} hide-label></rux-progress>
          <p class="small muted">${progress} of ${threshold} shares entered</p>
        </div>`
      : nothing}
    <form class="stack" @submit=${(e: Event) => e.preventDefault()} @keydown=${onEnter(add)}>
      <rux-input
        label=${threshold > 1 ? 'Key share' : 'Unseal key'}
        type="password"
        autocomplete="off"
        data-focus="yes"
        .value=${state.share}
        @ruxinput=${(e: Event) => (state.share = valueOf(e))}
      ></rux-input>
      ${errorBox(state.error)}
      <rux-button class="block" ?disabled=${!!state.busy} @click=${add}>${state.busy ?? (threshold > 1 ? 'Add share' : 'Unseal')}</rux-button>
    </form>
    ${progress > 0
      ? html`<div class="gate-foot"><button type="button" class="linkish" @click=${reset}>Discard the shares entered so far</button></div>`
      : nothing}
  </div>`;
}

function offlineView(): TemplateResult {
  return html`<div class="gate-card">
    <header>
      <h1>Cannot reach the server</h1>
      <p class="muted">Check your connection. This page keeps trying and continues by itself when the server answers.</p>
    </header>
    <rux-button class="block" secondary icon="refresh" @click=${() => refreshHealth()}>Try now</rux-button>
  </div>`;
}

function view(): TemplateResult | typeof nothing {
  if (state.newKey) return newKeyView(state.newKey);
  if (state.init) return initResultView(state.init);
  switch (session.phase) {
    case 'starting':
      return nothing;
    case 'offline':
      return offlineView();
    case 'setup':
      return setupView();
    case 'sealed':
      return sealedView();
    case 'ready':
      return nothing;
    case 'signed-out':
      if (state.devices) return devicesView(state.devices);
      if (state.mode === 'signup') return signUpView();
      if (state.mode === 'recover') return recoverView();
      if (state.mode === 'oidc') return oidcUnlockView();
      return signInView();
  }
}

export function renderGate(): void {
  if (!root) return;
  const phase = session.phase;
  if (phase !== seenPhase) {
    seenPhase = phase;
    state.error = null;
    state.focus = true;
    if (phase === 'signed-out') {
      if (!state.modeChosen) state.mode = 'signin';
      if (!state.username && session.remembered) state.username = session.remembered.username;
      warmKdf();
    }
    // While the server cannot serve, keep asking until it can.
    if (poll) clearInterval(poll);
    poll = phase === 'offline' || phase === 'sealed' || phase === 'setup' ? setInterval(() => void refreshHealth(), 4000) : null;
  }
  if (phase === 'starting' && !state.newKey && !state.init) return; // Keep the skeleton the server drew.
  if (!cleared) {
    cleared = true;
    root.replaceChildren();
  }
  render(view(), root);
  if (state.focus && phase !== 'ready' && !matchMedia('(pointer: coarse)').matches) {
    state.focus = false;
    queueMicrotask(() => focusField(root.querySelector('[data-focus="yes"]')));
  }
}
