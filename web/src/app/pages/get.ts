// A shared link: download a file with the key from the address, no account needed.

import { type TemplateResult, html, nothing, render } from 'lit-html';
import { ApiError, explain, getToken } from '../../lib/api';
import { type Manifest, decodeShare } from '../../lib/crypto/filecrypt';
import { type FileRef, fetchManifest, saveFile, transfers, watchTransfers } from '../../lib/files';
import { batched, fileIcon, fmtBytes, fmtLeft } from '../ui';
import { transfersView } from './files';

export function mount(root: HTMLElement): () => void {
  const host = root.querySelector<HTMLElement>('.inner')!;
  host.replaceChildren();
  const st = {
    ref: null as FileRef | null,
    manifest: null as (Manifest & { expires: number }) | null,
    error: null as string | null,
    busy: false,
    done: false,
  };

  const card = (body: TemplateResult): TemplateResult => html`<section class="gate-card wide" style="margin:0 auto">${body}</section>`;

  function view(): TemplateResult {
    if (st.error) {
      return card(html`<header>
          <h1>This link does not work</h1>
          <p class="muted">${st.error}</p>
        </header>
        <p class="small muted">Ask the person who sent it for a new link.</p>`);
    }
    const m = st.manifest;
    if (!m) return card(html`<span class="skel" style="width:50%;height:1.5rem"></span><span class="skel" style="width:80%"></span>`);
    const mine = transfers.filter((t) => t.kind === 'download');
    return card(html`<header>
        <h1>Someone shared a file with you</h1>
        <p class="muted">It is decrypted in this browser with the key from the link. The server that stores it cannot read it.</p>
      </header>
      <div class="msg-file">
        <span class="glyph"><rux-icon icon=${fileIcon(m.name, m.type)} size="1.25rem"></rux-icon></span>
        <span style="display:grid;min-width:0">
          <span class="ellipsis">${m.name}</span>
          <span class="small muted">${fmtBytes(m.size)}${m.expires ? ` · ${fmtLeft(m.expires)}` : ''}</span>
        </span>
      </div>
      ${mine.length ? transfersView(mine.slice(0, 1)) : nothing}
      <rux-button class="block" icon="cloud-download" ?disabled=${st.busy} @click=${download}
        >${st.busy ? 'Downloading…' : st.done ? 'Download again' : 'Download'}</rux-button
      >`);
  }

  const draw = batched(() => render(view(), host));

  async function download(): Promise<void> {
    if (!st.ref || !st.manifest || st.busy) return;
    st.busy = true;
    draw();
    try {
      await saveFile(st.ref, st.manifest, getToken());
      st.done = true;
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') st.error = explain(e);
    } finally {
      st.busy = false;
      draw();
    }
  }

  async function load(): Promise<void> {
    const share = decodeShare(location.hash.slice(1));
    if (!share) {
      st.error = 'The address is incomplete. Copy the whole link, including everything after the “#”.';
      return draw();
    }
    st.ref = { id: share.id, key: share.fileKey, own: false };
    try {
      st.manifest = await fetchManifest(st.ref, getToken());
    } catch (e) {
      st.error =
        e instanceof ApiError && (e.status === 401 || e.status === 404)
          ? 'The file was deleted, has expired, or its link was turned off.'
          : e instanceof ApiError
            ? explain(e)
            : 'The key in this link does not open the file.';
    }
    draw();
  }

  const stop = watchTransfers(draw);
  draw();
  void load();
  return () => {
    stop();
    render(nothing, host);
  };
}
