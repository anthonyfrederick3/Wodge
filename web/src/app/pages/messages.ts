// Messages: conversations on the left, the open one on the right.

import { type TemplateResult, html, nothing, render } from 'lit-html';
import { repeat } from 'lit-html/directives/repeat.js';
import { ifDefined } from 'lit-html/directives/if-defined.js';
import { live } from 'lit-html/directives/live.js';
import { explain } from '../../lib/api';
import { b64, unb64 } from '../../lib/bytes';
import { fetchManifest, saveFile, transfers, watchTransfers } from '../../lib/files';
import { IdentityChanged, type ChatMessage, type Contact } from '../../lib/messaging';
import { services } from '../services';
import { setHash } from '../shell';
import { batched, confirm, fail, fileIcon, fmtBytes, fmtClock, fmtDay, fmtShort, focusField, initials, onEnter, openDialog, toast, valueOf } from '../ui';
import { droppedFiles, transfersView } from './files';

const STATE_ICON: Record<string, [icon: string, label: string]> = {
  sending: ['schedule', 'Sending'],
  sent: ['done', 'Sent'],
  delivered: ['done-all', 'Delivered'],
  failed: ['error-outline', 'Not sent'],
};

export function mount(root: HTMLElement): () => void {
  const s = services()!;
  const { chat, files } = s;
  const split = root.querySelector<HTMLElement>('.split')!;
  const listPane = split.querySelector<HTMLElement>('.list-pane')!;
  const threadPane = split.querySelector<HTMLElement>('.detail-pane')!;
  listPane.replaceChildren();
  threadPane.replaceChildren();

  const st = {
    peer: null as string | null,
    adding: '',
    addError: undefined as string | undefined,
    addBusy: false,
    changedIdentity: undefined as string | undefined,
    drafts: new Map<string, string>(),
    /** Uploads started from the composer, by transfer name. */
    attaching: 0,
    toBottom: true,
  };

  const drawList = batched(() => render(listView(), listPane));

  /** Draw the thread and keep the reading position: stay at the bottom, or stay put. */
  const drawThread = batched(() => {
    const before = threadPane.querySelector<HTMLElement>('.pane-body');
    const stick = st.toBottom || !before || before.scrollHeight - before.scrollTop - before.clientHeight < 96;
    const fromBottom = before ? before.scrollHeight - before.scrollTop : 0;
    render(threadView(), threadPane);
    const body = threadPane.querySelector<HTMLElement>('.pane-body');
    if (body) body.scrollTop = stick ? body.scrollHeight : body.scrollHeight - fromBottom;
    st.toBottom = false;
  });

  const draw = () => {
    split.dataset.view = st.peer ? 'detail' : 'list';
    drawList();
    drawThread();
  };

  async function open(uid: string | null): Promise<void> {
    if (uid === st.peer) return;
    st.peer = uid;
    st.toBottom = true;
    setHash(uid ?? '');
    if (uid) await chat.openThread(uid);
    else chat.closeThread();
    draw();
    if (uid && !matchMedia('(pointer: coarse)').matches) setTimeout(() => threadPane.querySelector('textarea')?.focus(), 0);
  }

  async function add(): Promise<void> {
    const name = st.adding.trim();
    if (!name || st.addBusy) return;
    st.addBusy = true;
    st.addError = undefined;
    st.changedIdentity = undefined;
    drawList();
    try {
      const contact = await chat.addContact(name);
      st.adding = '';
      await open(contact.uid);
    } catch (e) {
      st.addError = explain(e);
      if (e instanceof IdentityChanged) st.changedIdentity = e.uid;
    } finally {
      st.addBusy = false;
      drawList();
    }
  }

  async function removeSavedIdentity(): Promise<void> {
    const uid = st.changedIdentity;
    if (!uid || st.addBusy) return;
    if (!(await confirm({
      title: 'Remove the saved identity?',
      message: 'Confirm the new safety number with your contact before sending messages. Removing the saved identity also clears its local conversation.',
      confirm: 'Remove saved identity',
    }))) return;
    try {
      await chat.removeContact(uid);
      st.changedIdentity = undefined;
      st.addError = undefined;
      drawList();
    } catch (e) {
      fail(explain(e));
    }
  }

  function send(): void {
    const box = threadPane.querySelector<HTMLTextAreaElement>('textarea');
    const peer = st.peer;
    if (!box || !peer || !box.value.trim()) return;
    const text = box.value;
    box.value = '';
    box.style.height = '';
    st.drafts.delete(peer);
    st.toBottom = true;
    void chat.sendText(peer, text);
  }

  function attach(list: Iterable<File>): void {
    const peer = st.peer;
    if (!peer) return;
    for (const file of list) {
      st.attaching++;
      drawThread();
      files
        .upload(file, { scope: 'transfer' })
        .then((f) => chat.sendFile(peer, { id: f.id, key: b64(f.key), name: f.name, size: f.size, type: f.type }))
        .catch((e) => {
          if ((e as Error)?.name !== 'AbortError') fail(`“${file.name}” was not sent. ${explain(e)}`);
        })
        .finally(() => {
          st.attaching--;
          st.toBottom = true;
          drawThread();
        });
    }
  }

  async function downloadFile(m: ChatMessage): Promise<void> {
    if (!m.file) return;
    try {
      const ref = { id: m.file.id, key: unb64(m.file.key), own: false };
      await saveFile(ref, await fetchManifest(ref));
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') fail(`“${m.file.name}” could not be downloaded. ${explain(e)}`);
    }
  }

  function verify(c: Contact): void {
    let number = '';
    const dialog = openDialog(
      (close) => html`
        <span slot="header">Verify ${c.displayName}</span>
        <div class="dialog-body" style="user-select:text">
          <p>
            Compare these numbers with ${c.displayName} in person or on a call. If you both see the same numbers, nobody sits
            between you.
          </p>
          <div class="safety" aria-label="Safety number">${number ? number.split(' ').map((g) => html`<span>${g}</span>`) : html`<span>…</span>`}</div>
          <p class="small muted">The numbers come from both account keys. They change only if one of you makes a new account.</p>
        </div>
        <div slot="footer" class="dialog-foot">
          <rux-button secondary @click=${close}>Close</rux-button>
          <rux-button
            @click=${() => {
              void chat.setVerified(c.uid, !c.verified);
              close();
            }}
            >${c.verified ? 'Remove verification' : 'They match'}</rux-button
          >
        </div>
      `,
    );
    void chat.safetyNumber(c.uid).then((n) => {
      number = n;
      dialog.update();
    });
  }

  async function removeContact(c: Contact): Promise<void> {
    const sure = await confirm({
      title: `Delete the conversation with ${c.displayName}?`,
      message: `The messages and the contact are removed from this browser. ${c.displayName} keeps their copy.`,
      confirm: 'Delete',
    });
    if (!sure) return;
    await chat.removeContact(c.uid);
    await open(null);
  }

  // ---------------------------------------------------------------- list

  function listView(): TemplateResult {
    const people = chat.list();
    return html`
      <div class="pane-head tall">
        <form class="add-contact" @submit=${(e: Event) => e.preventDefault()} @keydown=${onEnter(add)}>
          <rux-input
            placeholder="Username to message"
            aria-label="Start a conversation by exact username"
            autocomplete="off"
            spellcheck="false"
            data-search
            .value=${live(st.adding)}
            ?invalid=${!!st.addError}
            error-text=${ifDefined(st.addError)}
            @ruxinput=${(e: Event) => {
              st.adding = valueOf(e);
              if (st.addError) {
                st.addError = undefined;
                st.changedIdentity = undefined;
                drawList();
              }
            }}
          ></rux-input>
          <rux-button icon="person-add" ?disabled=${st.addBusy} @click=${add}>Start</rux-button>
          ${st.changedIdentity ? html`
            <rux-button secondary @click=${removeSavedIdentity}>Remove saved identity</rux-button>
          ` : nothing}
        </form>
      </div>
      ${chat.link === 'passive'
        ? html`<div class="banner">
            <span class="grow">Messages arrive in another tab of this browser.</span>
            <rux-button size="small" secondary @click=${() => chat.takeOver()}>Use this tab</rux-button>
          </div>`
        : nothing}
      <div class="pane-body">
        ${!chat.loaded
          ? [0, 1, 2].map(() => html`<div class="skel-row"><span class="skel"></span><span class="skel"></span></div>`)
          : people.length
            ? html`<ul class="rows">
                ${repeat(
                  people,
                  (c) => c.uid,
                  (c) =>
                    html`<li>
                      <button type="button" class="row" aria-current=${c.uid === st.peer ? 'true' : 'false'} @click=${() => open(c.uid)}>
                        <span class="glyph round">${initials(c.displayName)}</span>
                        <span class="text">
                          <span class="title">${c.displayName}</span>
                          <span class="sub">${c.last ? `${c.last.out ? 'You: ' : ''}${c.last.text}` : `@${c.username}`}</span>
                        </span>
                        <span class="aside">
                          <span>${c.last ? fmtShort(c.last.ts) : ''}</span>
                          ${c.unread ? html`<span class="badge" aria-label="${c.unread} unread">${c.unread > 99 ? '99+' : c.unread}</span>` : nothing}
                        </span>
                      </button>
                    </li>`,
                )}
              </ul>`
            : html`<div class="empty">
                <h2>No conversations yet</h2>
                <p>
                  Enter someone's exact username above to start one. Every message is encrypted separately for each of their
                  browsers, so the server only passes on what it cannot read.
                </p>
                <p class="small">Your username is <strong>${s.u.me.username}</strong>.</p>
              </div>`}
      </div>
    `;
  }

  // -------------------------------------------------------------- thread

  function bubble(m: ChatMessage, prev: ChatMessage | undefined, peer: string): TemplateResult {
    const day = !prev || fmtDay(prev.ts) !== fmtDay(m.ts) ? html`<div class="day">${fmtDay(m.ts)}</div>` : nothing;
    if (m.kind === 'notice') return html`${day}<div class="note">${m.body}</div>`;
    const state = m.out && m.state ? STATE_ICON[m.state] : undefined;
    const turn = !prev || prev.out !== m.out || prev.kind === 'notice';
    return html`${day}
      <div class="msg ${m.out ? 'out' : ''} ${turn ? 'turn' : ''} ${m.state === 'failed' ? 'failed' : ''}">
        ${m.kind === 'file' && m.file
          ? html`<div class="msg-file">
              <span class="glyph"><rux-icon icon=${fileIcon(m.file.name, m.file.type)} size="1.25rem"></rux-icon></span>
              <span class="text" style="display:grid;min-width:0">
                <span class="ellipsis">${m.file.name}</span><span class="small muted">${fmtBytes(m.file.size)}</span>
              </span>
              <rux-button icon-only borderless icon="cloud-download" title="Download" @click=${() => downloadFile(m)}>Download</rux-button>
            </div>`
          : nothing}
        ${m.body ? html`<div class="body">${m.body}</div>` : nothing}
        <div class="stamp">
          <span>${fmtClock(m.ts)}</span>
          ${state ? html`<rux-icon icon=${state[0]} size="0.875rem" title=${state[1]} aria-label=${state[1]}></rux-icon>` : nothing}
        </div>
        ${m.state === 'failed'
          ? html`<div class="small">
              <span class="error-text">${m.error ?? 'Not sent.'}</span>
              <button type="button" class="linkish" @click=${() => chat.retry(peer, m.id)}>Try again</button>
            </div>`
          : nothing}
      </div>`;
  }

  function threadView(): TemplateResult {
    const c = st.peer ? chat.contacts.get(st.peer) : undefined;
    if (!c) {
      return html`<div class="pane-body">
        <div class="empty">
          <h2>${chat.contacts.size ? 'Select a conversation' : 'Messages are end-to-end encrypted'}</h2>
          <p>Only the browsers of the people in a conversation hold the keys. A new key is used for every message.</p>
        </div>
      </div>`;
    }
    const uploading = transfers.filter((t) => t.kind === 'upload' && t.state === 'active');
    return html`
      <div class="pane-head">
        <rux-button class="back" icon-only borderless icon="arrow-back" @click=${() => open(null)}>Back to conversations</rux-button>
        <span class="glyph round">${initials(c.displayName)}</span>
        <div class="detail-head" style="display:grid">
          <h1>${c.displayName}</h1>
          <span class="small muted ellipsis">@${c.username}</span>
        </div>
        ${c.verified ? html`<rux-tag class="fit" status="pass">Verified</rux-tag>` : nothing}
        <rux-button secondary size="small" icon="verified-user" @click=${() => verify(c)}>${c.verified ? 'Safety number' : 'Verify'}</rux-button>
        <rux-button icon-only borderless icon="delete" title="Delete this conversation" @click=${() => removeContact(c)}>Delete this conversation</rux-button>
      </div>
      <div class="pane-body" @dragover=${(e: DragEvent) => e.preventDefault()} @drop=${(e: DragEvent) => {
        e.preventDefault();
        attach(droppedFiles(e.dataTransfer));
      }}>
        <div class="thread">
          ${chat.threadMore
            ? html`<div style="align-self:center"><rux-button borderless size="small" @click=${() => chat.loadEarlier()}>Show earlier messages</rux-button></div>`
            : nothing}
          ${chat.thread.length
            ? repeat(
                chat.thread,
                (m) => m.id,
                (m, i) => bubble(m, chat.thread[i - 1], c.uid),
              )
            : html`<div class="note">No messages yet. Say hello to ${c.displayName}.</div>`}
        </div>
      </div>
      ${st.attaching && uploading.length ? transfersView(uploading) : nothing}
      <div class="composer">
        <rux-button icon-only borderless icon="attach-file" title="Send a file" @click=${() => threadPane.querySelector<HTMLInputElement>('input[type=file]')?.click()}
          >Send a file</rux-button
        >
        <textarea
          rows="1"
          placeholder="Message ${c.displayName}"
          aria-label="Message ${c.displayName}"
          .value=${st.drafts.get(c.uid) ?? ''}
          @input=${(e: Event) => {
            const box = e.target as HTMLTextAreaElement;
            st.drafts.set(c.uid, box.value);
            box.style.height = 'auto';
            box.style.height = `${Math.min(160, box.scrollHeight + 2)}px`;
          }}
          @keydown=${(e: KeyboardEvent) => {
            // Enter sends; Shift+Enter, and Enter on a phone keyboard, start a new line.
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !matchMedia('(pointer: coarse)').matches) {
              e.preventDefault();
              send();
            }
          }}
        ></textarea>
        <rux-button icon="send" @click=${send}>Send</rux-button>
        <input
          type="file"
          multiple
          class="sr-only"
          tabindex="-1"
          aria-hidden="true"
          @change=${(e: Event) => {
            const input = e.target as HTMLInputElement;
            attach(input.files ?? []);
            input.value = '';
          }}
        />
      </div>
    `;
  }

  // ------------------------------------------------------------- wiring

  chat.attentive = () => document.visibilityState === 'visible' && document.hasFocus() && st.peer !== null;
  const seen = () => {
    if (st.peer && chat.attentive()) void chat.markRead(st.peer);
  };
  window.addEventListener('focus', seen);

  function intent(): void {
    const hash = decodeURIComponent(location.hash.slice(1));
    if (hash === 'new') {
      setHash('');
      void open(null).then(() => setTimeout(() => focusField(listPane.querySelector('rux-input')), 0));
    } else if (hash && chat.contacts.has(hash)) void open(hash);
    else if (hash && chat.loaded) setHash('');
  }
  window.addEventListener('astronote:intent', intent);
  window.addEventListener('hashchange', intent);

  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && st.peer && !document.querySelector('dialog[open], rux-dialog[open]')) void open(null);
  };
  window.addEventListener('keydown', keys);

  let wasLoaded = chat.loaded;
  const stop = [
    chat.watch((what) => {
      if (what === 'thread') drawThread();
      else draw();
      if (!wasLoaded && chat.loaded) {
        wasLoaded = true;
        intent();
      }
    }),
    watchTransfers(() => {
      if (st.attaching) drawThread();
    }),
  ];
  draw();
  intent();

  return () => {
    for (const fn of stop) fn();
    chat.attentive = () => false;
    chat.closeThread();
    window.removeEventListener('focus', seen);
    window.removeEventListener('astronote:intent', intent);
    window.removeEventListener('hashchange', intent);
    window.removeEventListener('keydown', keys);
    render(nothing, listPane);
    render(nothing, threadPane);
  };
}
