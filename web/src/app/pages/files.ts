// Files: upload, download, share by link, send to a contact.

import { type TemplateResult, html, nothing, render } from 'lit-html';
import { repeat } from 'lit-html/directives/repeat.js';
import { explain } from '../../lib/api';
import { b64 } from '../../lib/bytes';
import type { Manifest } from '../../lib/crypto/filecrypt';
import { type FileEntry, type Transfer, clearFinishedTransfers, saveFile, transfers, watchTransfers } from '../../lib/files';
import { type Services, services } from '../services';
import { go, setHash } from '../shell';
import { batched, confirm, copy, fail, fileIcon, fmtBytes, fmtLeft, fmtShort, initials, openDialog, toast } from '../ui';

export const manifestOf = (f: FileEntry): Manifest => ({
  v: 1,
  name: f.name,
  size: f.size,
  type: f.type,
  modified: f.modified,
  chunkSize: f.chunkSize,
  chunks: f.chunks,
});

/** Encrypt and upload files. Works from any page; failures are always reported. */
export function uploadAll(s: Services, list: Iterable<File>, onDone?: (entry: FileEntry) => void): void {
  for (const file of list) {
    s.files.upload(file).then(
      (entry) => onDone?.(entry),
      (e) => {
        if ((e as Error)?.name !== 'AbortError') fail(`“${file.name}” was not uploaded. ${explain(e)}`);
      },
    );
  }
}

/** Files from a drop, without the folders a browser lists as empty files. */
export function droppedFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const out: File[] = [];
  let folders = 0;
  for (const item of data.items) {
    if (item.kind !== 'file') continue;
    if (item.webkitGetAsEntry?.()?.isDirectory) folders++;
    else {
      const file = item.getAsFile();
      if (file) out.push(file);
    }
  }
  if (folders) toast('Folders cannot be uploaded directly. Compress the folder into one file first.', { status: 'serious' });
  return out;
}

export function transferLine(t: Transfer): string {
  const seconds = Math.max(0.001, ((t.finished ?? performance.now()) - t.started) / 1000);
  const rate = `${fmtBytes(t.done / seconds)}/s`;
  if (t.state === 'active') return `${fmtBytes(t.done)} of ${fmtBytes(t.size)} · ${rate}`;
  if (t.state === 'failed') return t.error ?? 'Failed';
  if (t.state === 'cancelled') return 'Cancelled';
  const saved = t.kind === 'upload' && t.size > 0 && t.wire < t.size * 0.97 ? ` · stored ${Math.min(99, Math.round((1 - t.wire / t.size) * 100))}% smaller` : '';
  return `${t.kind === 'upload' ? 'Uploaded' : 'Downloaded'} ${fmtBytes(t.size)} in ${seconds < 0.1 ? 'under 0.1' : seconds < 10 ? seconds.toFixed(1) : seconds.toFixed(0)} s · ${rate}${saved}`;
}

export function transfersView(list: Transfer[]): TemplateResult {
  return html`<div class="transfers">
    ${repeat(
      list,
      (t) => t.id,
      (t) =>
        html`<div class="transfer">
          <span class="glyph"><rux-icon icon=${t.kind === 'upload' ? 'cloud-upload' : 'cloud-download'} size="1.25rem"></rux-icon></span>
          <span class="ellipsis">${t.name}</span>
          ${t.state === 'active'
            ? html`<rux-button class="cancel" icon-only borderless icon="clear" title="Cancel" @click=${() => t.cancel()}>Cancel</rux-button>`
            : nothing}
          <span class="bar small ${t.state === 'failed' ? 'error-text' : 'muted'}">
            ${t.state === 'active' ? html`<rux-progress .value=${t.done} .max=${Math.max(1, t.size)} hide-label></rux-progress>` : nothing}
            ${transferLine(t)}
          </span>
        </div>`,
    )}
  </div>`;
}

export function mount(root: HTMLElement): () => void {
  const s = services()!;
  const { files, chat } = s;
  const page = root.querySelector<HTMLElement>('.page')!;
  page.replaceChildren();
  const st = { dragging: 0, flash: '' };

  const draw = batched(() => render(view(), page));
  const pick = () => page.querySelector<HTMLInputElement>('input[type=file]')?.click();

  async function download(f: FileEntry): Promise<void> {
    try {
      await saveFile(files.ref(f), manifestOf(f));
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') fail(`“${f.name}” was not downloaded. ${explain(e)}`);
    }
  }

  async function copyLink(f: FileEntry): Promise<void> {
    try {
      const fresh = !f.link;
      if (fresh) await files.setLink(f.id, true);
      await copy(files.shareLink(f), 'Link');
      if (fresh) toast('Anyone with this link can download the file, without an account, until you turn the link off.', { seconds: 8 });
    } catch (e) {
      fail(explain(e));
    }
  }

  async function linkOff(f: FileEntry): Promise<void> {
    try {
      await files.setLink(f.id, false);
      toast('Link turned off. Copies of the link no longer work.');
    } catch (e) {
      fail(explain(e));
    }
  }

  async function remove(f: FileEntry): Promise<void> {
    const sure = await confirm({
      title: `Delete “${f.name}”?`,
      message: 'It is erased from the server. Links to it and copies sent in messages stop working. This cannot be undone.',
      confirm: 'Delete',
    });
    if (!sure) return;
    try {
      await files.remove(f.id);
    } catch (e) {
      fail(explain(e));
    }
  }

  function send(f: FileEntry): void {
    const people = chat.list();
    const dialog = openDialog(
      (close) => html`
        <span slot="header">Send “${f.name}”</span>
        <div class="dialog-body">
          ${people.length
            ? html`<p class="muted">The file key travels inside an end-to-end encrypted message.</p>
                <div class="contact-pick">
                  ${people.map(
                    (c) =>
                      html`<button
                        type="button"
                        class="row"
                        @click=${() => {
                          close();
                          chat.sendFile(c.uid, { id: f.id, key: b64(f.key), name: f.name, size: f.size, type: f.type }).then(
                            () => toast(`Sent to ${c.displayName}.`, { action: { label: 'Open', run: () => go('/messages/', c.uid) } }),
                            (e) => fail(explain(e)),
                          );
                        }}
                      >
                        <span class="glyph round">${initials(c.displayName)}</span>
                        <span class="text"><span class="title">${c.displayName}</span><span class="sub">@${c.username}</span></span>
                      </button>`,
                  )}
                </div>`
            : html`<p>You have no conversations yet. Start one in Messages, then send files from there or from here.</p>`}
        </div>
        <div slot="footer" class="dialog-foot">
          <rux-button secondary @click=${close}>Cancel</rux-button>
          ${people.length
            ? nothing
            : html`<rux-button
                @click=${() => {
                  close();
                  go('/messages/', 'new');
                }}
                >Go to Messages</rux-button
              >`}
        </div>
      `,
    );
    void dialog;
  }

  function row(f: FileEntry): TemplateResult {
    return html`<div class="file-row" data-id=${f.id} aria-current=${st.flash === f.id ? 'true' : 'false'}>
      <div class="file-name">
        <span class="glyph"><rux-icon icon=${fileIcon(f.name, f.type)} size="1.25rem"></rux-icon></span>
        <span class="text">
          <span class="ellipsis" title=${f.name}>${f.name}</span>
          <span class="small muted ellipsis">
            ${fmtBytes(f.size)} · ${fmtShort(f.created)}${f.expires ? ` · ${fmtLeft(f.expires)}` : ''}
            ${f.link
              ? html` · <button type="button" class="pill on" title="Turn the link off" @click=${() => linkOff(f)}>Link on · turn off</button>`
              : nothing}
          </span>
        </span>
      </div>
      <span class="num wide-only">${fmtBytes(f.size)}</span>
      <span class="num wide-only">${fmtShort(f.created)}</span>
      <div class="actions">
        <rux-button icon-only borderless icon="cloud-download" title="Download" @click=${() => download(f)}>Download</rux-button>
        <rux-button icon-only borderless icon="link" title="Copy a share link" @click=${() => copyLink(f)}>Copy a share link</rux-button>
        <rux-button icon-only borderless icon="send" title="Send in a message" @click=${() => send(f)}>Send in a message</rux-button>
        <rux-button icon-only borderless icon="delete" title="Delete" @click=${() => remove(f)}>Delete</rux-button>
      </div>
    </div>`;
  }

  function table(title: string, note: string, list: FileEntry[]): TemplateResult {
    return html`<section class="pane" aria-label=${title}>
      <div class="section-title">
        <h2>${title}</h2>
        <span class="small muted">${note}</span>
      </div>
      <div class="file-table">
        <div class="file-row head"><span>Name</span><span class="num">Size</span><span class="num">Added</span><span></span></div>
        ${repeat(list, (f) => f.id, row)}
      </div>
    </section>`;
  }

  function view(): TemplateResult {
    const mine = files.entries.filter((f) => f.scope === 'drive');
    const sent = files.entries.filter((f) => f.scope === 'transfer');
    const use = files.usage();
    const saved = use.size > 0 && use.stored < use.size * 0.97 ? ` · ${fmtBytes(use.stored)} on the server after compression` : '';
    return html`<div class="inner">
        <div class="page-head">
          <div class="titles">
            <h1>Files</h1>
            <p class="small muted">
              ${use.count ? `${use.count === 1 ? '1 file' : `${use.count} files`} · ${fmtBytes(use.size)}${saved}` : 'Compressed and encrypted in this browser before upload.'}
            </p>
          </div>
          <rux-button icon="cloud-upload" @click=${pick}>Upload files</rux-button>
          <input
            type="file"
            multiple
            class="sr-only"
            tabindex="-1"
            aria-hidden="true"
            @change=${(e: Event) => {
              const input = e.target as HTMLInputElement;
              uploadAll(s, input.files ?? []);
              input.value = '';
            }}
          />
        </div>
        ${transfers.length
          ? html`<section class="pane" aria-label="Transfers">
              <div class="section-title">
                <h2>Transfers</h2>
                <span class="grow"></span>
                ${transfers.some((t) => t.state !== 'active')
                  ? html`<rux-button borderless size="small" @click=${clearFinishedTransfers}>Clear finished</rux-button>`
                  : nothing}
              </div>
              ${transfersView(transfers)}
            </section>`
          : nothing}
        ${!files.loaded
          ? html`<section class="pane">${[0, 1, 2, 3].map(() => html`<div class="skel-row"><span class="skel"></span><span class="skel"></span></div>`)}</section>`
          : nothing}
        ${files.loaded && !files.entries.length
          ? html`<div class="dropzone">
              <rux-icon icon="cloud-upload" size="2.5rem"></rux-icon>
              <h2>Drop files here to upload them</h2>
              <p>Each file is compressed, then encrypted with its own key, before it leaves this browser. Share one with a link, or send it in a message.</p>
              <rux-button secondary @click=${pick}>Choose files</rux-button>
            </div>`
          : nothing}
        ${mine.length ? table('My files', 'Kept until you delete them', mine) : nothing}
        ${sent.length ? table('Sent in messages', 'Removed automatically when they expire', sent) : nothing}
      </div>
      ${st.dragging > 0 ? html`<div class="drop-veil">Drop to encrypt and upload</div>` : nothing}`;
  }

  // Dropping anywhere on the page uploads.
  const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  const over = (e: DragEvent) => {
    if (hasFiles(e)) e.preventDefault();
  };
  const enter = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    st.dragging++;
    draw();
  };
  const leave = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    st.dragging = Math.max(0, st.dragging - 1);
    draw();
  };
  const drop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    st.dragging = 0;
    uploadAll(s, droppedFiles(e.dataTransfer));
    draw();
  };
  root.addEventListener('dragover', over);
  root.addEventListener('dragenter', enter);
  root.addEventListener('dragleave', leave);
  root.addEventListener('drop', drop);

  function intent(): void {
    const hash = decodeURIComponent(location.hash.slice(1));
    if (!hash) return;
    setHash('');
    if (hash === 'upload') setTimeout(pick, 0);
    else if (hash.startsWith('file-')) {
      st.flash = hash.slice(5);
      draw();
      setTimeout(() => page.querySelector(`[data-id="${CSS.escape(st.flash)}"]`)?.scrollIntoView({ block: 'center' }), 0);
    }
  }
  window.addEventListener('astronote:intent', intent);

  const stop = [files.watch(draw), watchTransfers(draw)];
  void files.refresh().catch(() => {});
  render(view(), page);
  intent();

  return () => {
    for (const fn of stop) fn();
    window.removeEventListener('astronote:intent', intent);
    root.removeEventListener('dragover', over);
    root.removeEventListener('dragenter', enter);
    root.removeEventListener('dragleave', leave);
    root.removeEventListener('drop', drop);
    render(nothing, page);
  };
}
