// The vault: a searchable list on the left, one item on the right.

import { defineCustomElement as defineSlider } from '@astrouxds/astro-web-components/components/rux-slider.js';
import { defineCustomElement as defineSwitch } from '@astrouxds/astro-web-components/components/rux-switch.js';
import { defineCustomElement as defineTextarea } from '@astrouxds/astro-web-components/components/rux-textarea.js';
import { type TemplateResult, html, nothing, render } from 'lit-html';
import { ifDefined } from 'lit-html/directives/if-defined.js';
import { repeat } from 'lit-html/directives/repeat.js';
import { explain } from '../../lib/api';
import { type Item, type ItemData, type ItemType, VersionConflict, generatePassword } from '../../lib/vault';
import { services } from '../services';
import { setHash } from '../shell';
import { batched, confirm, copy, fail, fmtAgo, fmtFull, focusField, isMac, mod, segments, toast, typing, valueOf } from '../ui';

defineSlider();
defineSwitch();
defineTextarea();

const TYPE: Record<ItemType, { one: string; many: string; icon: string }> = {
  login: { one: 'Login', many: 'Logins', icon: 'vpn-key' },
  note: { one: 'Note', many: 'Notes', icon: 'description' },
  secret: { one: 'Secret', many: 'Secrets', icon: 'lock' },
};
const FILTERS = ['All', 'Logins', 'Notes', 'Secrets'];
const FILTER_OF: Record<string, ItemType | 'all'> = { All: 'all', Logins: 'login', Notes: 'note', Secrets: 'secret' };
const KINDS = ['Login', 'Note', 'Secret'];
const KIND_OF: Record<string, ItemType> = { Login: 'login', Note: 'note', Secret: 'secret' };
const MASK = '••••••••••••';

interface Draft {
  id: string | null;
  basedOn: number;
  data: ItemData;
  tags: string;
  dirty: boolean;
  titleError: boolean;
}

interface History {
  id: string;
  current: number;
  versions: { v: number; created: number }[];
}

/** Only web addresses become links; anything else stays text. */
function safeUrl(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

function subtitle(item: Item): string {
  const d = item.data;
  if (d.type === 'login') return d.username || d.url || 'Login';
  if (d.type === 'secret') {
    const n = d.fields?.length ?? 0;
    return n === 1 ? '1 value' : `${n} values`;
  }
  return 'Note';
}

export function mount(root: HTMLElement): () => void {
  const { vault } = services()!;
  const split = root.querySelector<HTMLElement>('.split')!;
  const listPane = split.querySelector<HTMLElement>('.list-pane')!;
  const detailPane = split.querySelector<HTMLElement>('.detail-pane')!;
  listPane.replaceChildren();
  detailPane.replaceChildren();

  const rowHeight = 3.75 * parseFloat(getComputedStyle(document.documentElement).fontSize);
  const st = {
    query: '',
    type: 'all' as ItemType | 'all',
    trash: false,
    selected: null as string | null,
    draft: null as Draft | null,
    /** Set when a save lost a race: `theirs` is what the server holds now, or null if it was deleted. */
    conflict: null as { theirs: Item | null } | null,
    saving: false,
    reveal: new Set<string>(),
    history: null as History | 'loading' | null,
    old: null as { v: number; created: number; data: ItemData } | null,
    generator: { open: false, length: 20, symbols: true },
    scrollTop: 0,
    drawnTop: 0,
    viewport: 800,
  };

  let visible: Item[] = [];

  // ------------------------------------------------------------- actions

  const drawList = batched(() => render(listView(), listPane));
  const drawDetail = batched(() => render(detailView(), detailPane));
  const draw = () => {
    split.dataset.view = st.selected || st.draft ? 'detail' : 'list';
    drawList();
    drawDetail();
  };
  const focusLater = (selector: string) => setTimeout(() => focusField(detailPane.querySelector(selector)), 0);

  function show(id: string | null): void {
    st.selected = id;
    st.reveal.clear();
    st.history = null;
    st.old = null;
    setHash(id ?? '');
    draw();
  }

  async function leaveDraft(): Promise<boolean> {
    if (!st.draft?.dirty) return true;
    return confirm({ title: 'Discard your changes?', message: 'What you typed has not been saved.', confirm: 'Discard', deny: 'Keep editing' });
  }

  async function select(id: string | null): Promise<void> {
    if (id === st.selected && !st.draft) return;
    if (!(await leaveDraft())) return;
    st.draft = null;
    st.conflict = null;
    show(id);
  }

  async function startNew(type: ItemType): Promise<void> {
    if (!(await leaveDraft())) return;
    st.draft = { id: null, basedOn: 0, data: blank(type), tags: '', dirty: false, titleError: false };
    st.conflict = null;
    st.generator.open = false;
    st.selected = null;
    st.trash = false;
    setHash('');
    draw();
    focusLater('[data-focus]');
  }

  function blank(type: ItemType): ItemData {
    if (type === 'login') return { type, title: '', username: '', password: '', url: '', notes: '' };
    if (type === 'secret') return { type, title: '', fields: [{ k: '', v: '' }], notes: '' };
    return { type, title: '', notes: '' };
  }

  function edit(item: Item, data: ItemData = item.data): void {
    st.draft = {
      id: item.id,
      basedOn: item.version,
      data: structuredClone(data),
      tags: (data.tags ?? []).join(', '),
      dirty: data !== item.data,
      titleError: false,
    };
    if (st.draft.data.type === 'secret' && !st.draft.data.fields?.length) st.draft.data.fields = [{ k: '', v: '' }];
    st.conflict = null;
    st.old = null;
    st.generator.open = false;
    draw();
    focusLater('[data-focus]');
  }

  async function cancel(): Promise<void> {
    if (!(await leaveDraft())) return;
    st.draft = null;
    st.conflict = null;
    draw();
  }

  /** Change the draft. Fields keep their own text, so most edits need no redraw. */
  function change(apply: (d: ItemData) => void, redraw = false): void {
    if (!st.draft) return;
    apply(st.draft.data);
    st.draft.dirty = true;
    if (redraw) drawDetail();
  }

  function cleaned(d: Draft): ItemData {
    const data: ItemData = { ...d.data, title: d.data.title.trim() };
    const tags = d.tags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (tags.length) data.tags = [...new Set(tags)];
    else delete data.tags;
    if (data.type === 'secret') data.fields = (data.fields ?? []).filter((f) => f.k.trim() || f.v).map((f) => ({ k: f.k.trim(), v: f.v }));
    if (!data.notes) delete data.notes;
    if (!data.favorite) delete data.favorite;
    return data;
  }

  async function save(): Promise<void> {
    const d = st.draft;
    if (!d || st.saving) return;
    if (!d.data.title.trim()) {
      d.titleError = true;
      drawDetail();
      focusLater('[data-focus]');
      return;
    }
    st.saving = true;
    drawDetail();
    try {
      const item = await vault.save(d.id, cleaned(d), d.basedOn);
      st.draft = null;
      st.conflict = null;
      st.trash = false;
      show(item.id);
    } catch (e) {
      if (e instanceof VersionConflict) st.conflict = { theirs: e.theirs };
      else fail(`Not saved. ${explain(e)}`);
    } finally {
      st.saving = false;
      draw();
    }
  }

  async function toggleFavorite(item: Item): Promise<void> {
    try {
      await vault.save(item.id, { ...item.data, favorite: !item.data.favorite }, item.version);
    } catch (e) {
      fail(e instanceof VersionConflict ? 'This item just changed in another browser. Try again.' : explain(e));
    }
  }

  async function trash(item: Item): Promise<void> {
    const index = visible.findIndex((i) => i.id === item.id);
    const next = visible[index + 1] ?? visible[index - 1] ?? null;
    try {
      await vault.trash(item.id);
      show(matchMedia('(max-width: 52rem)').matches ? null : (next?.id ?? null));
      toast(`“${item.data.title}” moved to the trash.`, {
        action: { label: 'Undo', run: () => void vault.restore(item.id).then(() => show(item.id), (e) => fail(explain(e))) },
      });
    } catch (e) {
      fail(explain(e));
    }
  }

  async function restore(item: Item): Promise<void> {
    try {
      await vault.restore(item.id);
      st.trash = false;
      show(item.id);
    } catch (e) {
      fail(explain(e));
    }
  }

  async function destroy(item: Item): Promise<void> {
    const sure = await confirm({
      title: `Delete “${item.data.title}” for good?`,
      message: 'Every version is erased from the server. This cannot be undone.',
      confirm: 'Delete forever',
    });
    if (!sure) return;
    try {
      await vault.destroy(item.id);
      show(null);
    } catch (e) {
      fail(explain(e));
    }
  }

  async function loadHistory(item: Item): Promise<void> {
    if (st.history && st.history !== 'loading' && st.history.id === item.id && st.history.current === item.version) return;
    st.history = 'loading';
    drawDetail();
    try {
      const h = await vault.history(item.id);
      if (st.selected !== item.id) return;
      st.history = { id: item.id, current: h.current, versions: [...h.versions].sort((a, b) => b.v - a.v) };
    } catch (e) {
      st.history = null;
      fail(explain(e));
    }
    drawDetail();
  }

  async function viewVersion(item: Item, v: number, created: number): Promise<void> {
    try {
      const data = await vault.version(item.id, v);
      if (st.selected !== item.id) return;
      st.old = { v, created, data };
      st.reveal.clear();
      drawDetail();
    } catch (e) {
      fail(explain(e));
    }
  }

  function generate(): void {
    const g = st.generator;
    g.open = true;
    change((d) => (d.password = generatePassword({ length: g.length, symbols: g.symbols })), true);
  }

  // ---------------------------------------------------------------- list

  function listView(): TemplateResult {
    visible = vault.list({ query: st.query, type: st.type, trash: st.trash });
    const counts = vault.counts();
    const filterLabel = FILTERS.find((f) => FILTER_OF[f] === st.type)!;
    return html`
      <div class="pane-head tall">
        <div class="line">
          <rux-input
            class="grow"
            type="search"
            placeholder=${st.trash ? 'Search the trash' : 'Search the vault'}
            aria-label=${st.trash ? 'Search the trash' : 'Search the vault'}
            data-search
            .value=${st.query}
            @ruxinput=${(e: Event) => {
              st.query = valueOf(e);
              st.scrollTop = 0;
              const body = listPane.querySelector('.pane-body');
              if (body) body.scrollTop = 0;
              drawList();
            }}
            @keydown=${searchKeys}
          ></rux-input>
          <rux-button icon="add" title="New item (N)" @click=${() => startNew(st.type === 'all' ? 'login' : st.type)}>New</rux-button>
        </div>
        <div class="filters">
          <rux-segmented-button
            size="small"
            .data=${segments(FILTERS, filterLabel)}
            @ruxchange=${(e: CustomEvent) => {
              st.type = FILTER_OF[e.detail] ?? 'all';
              drawList();
            }}
          ></rux-segmented-button>
        </div>
      </div>
      <div class="pane-body" @scroll=${onScroll}>${rows()}</div>
      <div class="pane-foot">
        <span>${st.trash ? `${counts.trash} in the trash` : counts.all === 1 ? '1 item' : `${counts.all} items`}${vault.synced ? '' : ' · syncing'}</span>
        ${st.trash
          ? html`<rux-button borderless size="small" icon="arrow-back" @click=${() => toggleTrash(false)}>Back to the vault</rux-button>`
          : html`<rux-button borderless size="small" icon="delete" @click=${() => toggleTrash(true)}
              >Trash${counts.trash ? ` (${counts.trash})` : ''}</rux-button
            >`}
      </div>
    `;
  }

  function toggleTrash(on: boolean): void {
    st.trash = on;
    st.query = '';
    if (!st.draft) show(null);
    else draw();
  }

  function rows(): TemplateResult {
    if (!vault.loaded) {
      return html`${[0, 1, 2, 3, 4, 5].map(() => html`<div class="skel-row"><span class="skel"></span><span class="skel"></span></div>`)}`;
    }
    if (!visible.length) return emptyList();
    // Only the rows in view exist in the page, so ten thousand items cost the same as ten.
    st.drawnTop = st.scrollTop;
    const first = Math.max(0, Math.floor(st.scrollTop / rowHeight) - 6);
    const count = Math.ceil(st.viewport / rowHeight) + 12;
    const slice = visible.slice(first, first + count);
    return html`<div class="virtual" style="height:${visible.length * rowHeight}px">
      <ul class="rows" style="transform:translateY(${first * rowHeight}px)">
        ${repeat(
          slice,
          (item) => item.id,
          (item) =>
            html`<li>
              <button type="button" class="row" aria-current=${item.id === st.selected ? 'true' : 'false'} @click=${() => select(item.id)}>
                <span class="glyph"><rux-icon icon=${TYPE[item.data.type].icon} size="1.25rem"></rux-icon></span>
                <span class="text"><span class="title">${item.data.title || 'Untitled'}</span><span class="sub">${subtitle(item)}</span></span>
                ${item.data.favorite
                  ? html`<span class="aside star" title="Favorite"><rux-icon icon="star" size="1rem"></rux-icon></span>`
                  : nothing}
              </button>
            </li>`,
        )}
      </ul>
    </div>`;
  }

  function emptyList(): TemplateResult {
    if (st.query) {
      return html`<div class="empty">
        <p>Nothing matches “${st.query}”. Search looks at titles, usernames, addresses and tags, never at secret values.</p>
        <rux-button
          secondary
          @click=${() => {
            st.query = '';
            drawList();
          }}
          >Clear the search</rux-button
        >
      </div>`;
    }
    if (st.trash) {
      return html`<div class="empty"><p>The trash is empty. Items you delete wait here until you remove them for good.</p></div>`;
    }
    if (st.type !== 'all') {
      const t = TYPE[st.type];
      return html`<div class="empty">
        <p>No ${t.many.toLowerCase()} yet.</p>
        <rux-button icon="add" @click=${() => startNew(st.type as ItemType)}>New ${t.one.toLowerCase()}</rux-button>
      </div>`;
    }
    return html`<div class="empty">
      <h2>Your vault is empty</h2>
      <p>Keep passwords, notes and keys here. Each one is encrypted in this browser before it is saved, so the server never sees it.</p>
      <div class="row-actions">
        <rux-button icon="vpn-key" @click=${() => startNew('login')}>New login</rux-button>
        <rux-button secondary icon="description" @click=${() => startNew('note')}>New note</rux-button>
        <rux-button secondary icon="lock" @click=${() => startNew('secret')}>New secret</rux-button>
      </div>
    </div>`;
  }

  function onScroll(e: Event): void {
    const body = e.currentTarget as HTMLElement;
    st.scrollTop = body.scrollTop;
    // Six spare rows are drawn on each side; redraw before they run out.
    if (Math.abs(st.scrollTop - st.drawnTop) > rowHeight * 3) drawList();
  }

  function searchKeys(e: KeyboardEvent): void {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      step(e.key === 'ArrowDown' ? 1 : -1);
    } else if (e.key === 'Escape' && st.query) {
      st.query = '';
      drawList();
    }
  }

  /** Move the selection through the list and keep it in view. */
  function step(by: number): void {
    if (!visible.length || st.draft) return;
    const at = visible.findIndex((i) => i.id === st.selected);
    const next = Math.max(0, Math.min(visible.length - 1, at < 0 ? (by > 0 ? 0 : visible.length - 1) : at + by));
    const body = listPane.querySelector<HTMLElement>('.pane-body');
    if (body) {
      const top = next * rowHeight;
      if (top < body.scrollTop) body.scrollTop = top;
      else if (top + rowHeight > body.scrollTop + body.clientHeight) body.scrollTop = top + rowHeight - body.clientHeight;
      st.scrollTop = body.scrollTop;
    }
    show(visible[next].id);
  }

  // -------------------------------------------------------------- detail

  function detailView(): TemplateResult {
    if (st.draft) return formView(st.draft);
    const item = st.selected ? vault.items.get(st.selected) : undefined;
    if (!item) {
      if (st.selected && vault.loaded && vault.synced) queueMicrotask(() => show(null)); // Deleted elsewhere.
      return html`<div class="pane-body">
        <div class="empty">
          <h2>${vault.items.size ? 'Select an item' : 'Nothing here yet'}</h2>
          <dl class="keys">
            <dt><kbd>/</kbd></dt>
            <dd>Search the vault</dd>
            <dt><kbd>N</kbd></dt>
            <dd>New item</dd>
            <dt><kbd>↑</kbd><kbd>↓</kbd></dt>
            <dd>Move through the list</dd>
            <dt><kbd>E</kbd></dt>
            <dd>Edit the open item</dd>
            <dt><kbd>${isMac ? '⌘K' : 'Ctrl K'}</kbd></dt>
            <dd>Search everything</dd>
          </dl>
        </div>
      </div>`;
    }
    const data = st.old?.data ?? item.data;
    const t = TYPE[data.type];
    return html`
      <div class="pane-head">
        <rux-button class="back" icon-only borderless icon="arrow-back" @click=${() => select(null)}>Back to the list</rux-button>
        <div class="detail-head">
          <span class="glyph"><rux-icon icon=${t.icon} size="1.25rem"></rux-icon></span>
          <h1>${data.title || 'Untitled'}</h1>
        </div>
        ${item.deleted
          ? html`<rux-button secondary icon="restore-from-trash" @click=${() => restore(item)}>Restore</rux-button>
              <rux-button icon-only borderless icon="delete-forever" title="Delete forever" @click=${() => destroy(item)}>Delete forever</rux-button>`
          : st.old
            ? nothing
            : html`<rux-button
                  icon-only
                  borderless
                  class=${item.data.favorite ? 'star' : ''}
                  icon=${item.data.favorite ? 'star' : 'star-border'}
                  title=${item.data.favorite ? 'Remove from favorites' : 'Add to favorites'}
                  @click=${() => toggleFavorite(item)}
                  >${item.data.favorite ? 'Remove from favorites' : 'Add to favorites'}</rux-button
                >
                <rux-button secondary icon="edit" title="Edit (E)" @click=${() => edit(item)}>Edit</rux-button>
                <rux-button icon-only borderless icon="delete" title="Move to the trash" @click=${() => trash(item)}>Move to the trash</rux-button>`}
      </div>
      <div class="pane-body">
        <div class="pad">
          <div class="detail">
            ${st.old
              ? html`<div class="callout">
                  <rux-status status="standby"></rux-status>
                  <div>
                    You are looking at version ${st.old.v}, saved ${fmtFull(st.old.created)}.
                    <div class="row-actions">
                      <rux-button size="small" @click=${() => edit(item, st.old!.data)}>Restore this version</rux-button>
                      <rux-button
                        size="small"
                        secondary
                        @click=${() => {
                          st.old = null;
                          drawDetail();
                        }}
                        >Back to the current version</rux-button
                      >
                    </div>
                  </div>
                </div>`
              : html`<div class="meta-line">
                  <span>${t.one}</span>
                  <span title=${fmtFull(item.updated)}>${item.deleted ? 'In the trash' : `Changed ${fmtAgo(item.updated)}`}</span>
                  <span>Version ${item.version}</span>
                </div>`}
            <dl class="fields">${fields(item.id, data)}</dl>
            ${st.old ? nothing : historyView(item)}
          </div>
        </div>
      </div>
    `;
  }

  function fields(id: string, d: ItemData): TemplateResult[] {
    const out: TemplateResult[] = [];
    const plain = (label: string, value: string, what = label) =>
      html`<div class="field">
        <dt>${label}</dt>
        <dd>${value}</dd>
        <div class="actions">
          <rux-button icon-only borderless icon="file-copy" title="Copy ${what.toLowerCase()}" @click=${() => copy(value, what)}
            >Copy ${what.toLowerCase()}</rux-button
          >
        </div>
      </div>`;
    const secret = (label: string, value: string, key: string, what = label) => {
      const shown = st.reveal.has(key);
      return html`<div class="field">
        <dt>${label}</dt>
        <dd class="secret">${shown ? value : MASK}</dd>
        <div class="actions">
          <rux-button
            icon-only
            borderless
            icon=${shown ? 'visibility-off' : 'visibility'}
            title=${shown ? `Hide ${what.toLowerCase()}` : `Show ${what.toLowerCase()}`}
            @click=${() => {
              if (shown) st.reveal.delete(key);
              else st.reveal.add(key);
              drawDetail();
            }}
            >${shown ? 'Hide' : 'Show'} ${what.toLowerCase()}</rux-button
          >
          <rux-button icon-only borderless icon="file-copy" title="Copy ${what.toLowerCase()}" @click=${() => copy(value, what, true)}
            >Copy ${what.toLowerCase()}</rux-button
          >
        </div>
      </div>`;
    };
    if (d.type === 'login') {
      if (d.username) out.push(plain('Username', d.username));
      if (d.password) out.push(secret('Password', d.password, `${id}:password`));
      if (d.url) {
        const href = safeUrl(d.url);
        out.push(
          html`<div class="field">
            <dt>Website</dt>
            <dd>${href ? html`<a href=${href} target="_blank" rel="noopener noreferrer">${d.url}</a>` : d.url}</dd>
            <div class="actions">
              <rux-button icon-only borderless icon="file-copy" title="Copy address" @click=${() => copy(d.url!, 'Address')}>Copy address</rux-button>
            </div>
          </div>`,
        );
      }
    }
    if (d.type === 'secret') {
      (d.fields ?? []).forEach((f, i) => out.push(secret(f.k || `Value ${i + 1}`, f.v, `${id}:f${i}`, f.k || 'value')));
    }
    if (d.notes) {
      out.push(
        html`<div class="field block-value">
          <dt>${d.type === 'note' ? 'Note' : 'Notes'}</dt>
          <dd class="prose">${d.notes}</dd>
          <div class="actions">
            <rux-button icon-only borderless icon="file-copy" title="Copy the note" @click=${() => copy(d.notes!, 'Note')}>Copy the note</rux-button>
          </div>
        </div>`,
      );
    }
    if (d.tags?.length) {
      out.push(
        html`<div class="field">
          <dt>Tags</dt>
          <dd class="tags">${d.tags.map((tag) => html`<span class="tag">${tag}</span>`)}</dd>
          <div class="actions"></div>
        </div>`,
      );
    }
    if (!out.length) out.push(html`<p class="muted">This item has no details yet.</p>`);
    return out;
  }

  function historyView(item: Item): TemplateResult | typeof nothing {
    if (item.version < 2) return nothing;
    const h = st.history;
    return html`<details
      class="history"
      ?open=${h !== null}
      @toggle=${(e: Event) => {
        if ((e.currentTarget as HTMLDetailsElement).open) void loadHistory(item);
      }}
    >
      <summary>Earlier versions</summary>
      ${h === 'loading' || !h
        ? html`<p class="muted small">Loading…</p>`
        : html`<ol>
            ${h.versions.map(
              (v) =>
                html`<li>
                  <span>Version ${v.v}</span>
                  <span class="muted grow">${fmtFull(v.created)}</span>
                  ${v.v === item.version
                    ? html`<span class="muted">Current</span>`
                    : html`<rux-button size="small" secondary @click=${() => viewVersion(item, v.v, v.created)}>View</rux-button>`}
                </li>`,
            )}
          </ol>`}
    </details>`;
  }

  // ---------------------------------------------------------------- form

  function formView(d: Draft): TemplateResult {
    const data = d.data;
    const t = TYPE[data.type];
    const text = (label: string, key: 'title' | 'username' | 'url', extra: { placeholder?: string; focus?: boolean; error?: string } = {}) =>
      html`<rux-input
        label=${label}
        autocomplete="off"
        spellcheck="false"
        placeholder=${ifDefined(extra.placeholder)}
        ?data-focus=${!!extra.focus}
        ?invalid=${!!extra.error}
        error-text=${ifDefined(extra.error)}
        .value=${data[key] ?? ''}
        @ruxinput=${(e: Event) => {
          const value = valueOf(e);
          const clear = key === 'title' && d.titleError && value.trim() !== '';
          if (clear) d.titleError = false;
          change((x) => (x[key] = value), clear);
        }}
      ></rux-input>`;
    return html`
      <div class="pane-head">
        <rux-button class="back" icon-only borderless icon="arrow-back" @click=${cancel}>Back</rux-button>
        <div class="detail-head"><h1>${d.id ? `Edit ${t.one.toLowerCase()}` : `New ${t.one.toLowerCase()}`}</h1></div>
        <rux-button secondary ?disabled=${st.saving} @click=${cancel}>Cancel</rux-button>
        <rux-button ?disabled=${st.saving} title="Save (${isMac ? '⌘' : 'Ctrl'} Enter)" @click=${save}>${st.saving ? 'Saving…' : 'Save'}</rux-button>
      </div>
      <div class="pane-body">
        <div class="pad">
          <div class="form" @keydown=${formKeys}>
            ${st.conflict ? conflictView(d, st.conflict.theirs) : nothing}
            ${d.id
              ? nothing
              : html`<rux-segmented-button
                  .data=${segments(KINDS, t.one)}
                  @ruxchange=${(e: CustomEvent) => {
                    const type = KIND_OF[e.detail] ?? 'login';
                    const title = data.title;
                    const notes = data.notes;
                    d.data = { ...blank(type), title, notes };
                    drawDetail();
                  }}
                ></rux-segmented-button>`}
            ${text('Title', 'title', {
              focus: true,
              placeholder: data.type === 'login' ? 'Where this login is used' : undefined,
              error: d.titleError ? 'Give it a title so you can find it again.' : undefined,
            })}
            ${data.type === 'login'
              ? html`${text('Username', 'username', { placeholder: 'Name or email address' })}
                  <div class="form-row">
                    <rux-input
                      label="Password"
                      type=${st.generator.open ? 'text' : 'password'}
                      class="mono"
                      autocomplete="new-password"
                      spellcheck="false"
                      .value=${data.password ?? ''}
                      @ruxinput=${(e: Event) => change((x) => (x.password = valueOf(e)))}
                    ></rux-input>
                    <rux-button secondary icon="autorenew" @click=${generate}>Generate</rux-button>
                  </div>
                  ${st.generator.open ? generatorView() : nothing} ${text('Website', 'url', { placeholder: 'example.com' })}`
              : nothing}
            ${data.type === 'secret' ? secretFields(d) : nothing}
            <rux-textarea
              label=${data.type === 'note' ? 'Note' : 'Notes'}
              rows=${data.type === 'note' ? 12 : 4}
              .value=${data.notes ?? ''}
              @ruxinput=${(e: Event) => change((x) => (x.notes = valueOf(e)))}
            ></rux-textarea>
            <rux-input
              label="Tags"
              autocomplete="off"
              help-text="Separate tags with commas. Search finds them."
              .value=${d.tags}
              @ruxinput=${(e: Event) => {
                d.tags = valueOf(e);
                d.dirty = true;
              }}
            ></rux-input>
            <rux-checkbox ?checked=${!!data.favorite} @ruxchange=${(e: Event) => change((x) => (x.favorite = (e.target as HTMLInputElement).checked))}
              >Favorite: keep it at the top of the list</rux-checkbox
            >
          </div>
        </div>
      </div>
    `;
  }

  function generatorView(): TemplateResult {
    const g = st.generator;
    return html`<div class="generator">
      <rux-slider
        label="Length: ${g.length} characters"
        min="8"
        max="64"
        .value=${g.length}
        @ruxinput=${(e: Event) => {
          g.length = Number(valueOf(e)) || 20;
          generate();
        }}
      ></rux-slider>
      <rux-switch
        label="Symbols"
        ?checked=${g.symbols}
        @ruxchange=${(e: Event) => {
          g.symbols = (e.target as HTMLInputElement).checked;
          generate();
        }}
      ></rux-switch>
    </div>`;
  }

  function secretFields(d: Draft): TemplateResult {
    const list = d.data.fields ?? [];
    return html`<div class="stack" style="gap:.5rem">
      ${list.map(
        (f, i) =>
          html`<div class="kv-row">
            <rux-input
              label=${i === 0 ? 'Name' : ''}
              aria-label="Name"
              autocomplete="off"
              spellcheck="false"
              placeholder="API_KEY"
              .value=${f.k}
              @ruxinput=${(e: Event) => change(() => (f.k = valueOf(e)))}
            ></rux-input>
            <rux-input
              label=${i === 0 ? 'Value' : ''}
              aria-label="Value"
              type="password"
              class="mono"
              autocomplete="new-password"
              spellcheck="false"
              .value=${f.v}
              @ruxinput=${(e: Event) => change(() => (f.v = valueOf(e)))}
            ></rux-input>
            <rux-button
              icon-only
              borderless
              icon="clear"
              title="Remove this value"
              ?disabled=${list.length === 1}
              @click=${() => change((x) => x.fields!.splice(i, 1), true)}
              >Remove this value</rux-button
            >
          </div>`,
      )}
      <div><rux-button secondary size="small" icon="add" @click=${() => change((x) => (x.fields ??= []).push({ k: '', v: '' }), true)}>Add a value</rux-button></div>
    </div>`;
  }

  function conflictView(d: Draft, theirs: Item | null): TemplateResult {
    return html`<div class="callout caution" role="alert">
      <rux-status status="serious"></rux-status>
      <div>
        ${theirs
          ? `This item was changed in another browser ${fmtAgo(theirs.updated)}, while you were editing it.`
          : 'This item was deleted in another browser while you were editing it.'}
        <div class="row-actions">
          <rux-button
            size="small"
            @click=${() => {
              d.basedOn = theirs?.version ?? 0;
              if (!theirs) d.id = null;
              st.conflict = null;
              void save();
            }}
            >Save mine anyway</rux-button
          >
          <rux-button
            size="small"
            secondary
            @click=${() => {
              st.draft = null;
              st.conflict = null;
              show(theirs?.id ?? null);
            }}
            >Discard mine</rux-button
          >
        </div>
        <p class="small muted" style="margin-top:.5rem">Both versions stay in the item's history.</p>
      </div>
    </div>`;
  }

  function formKeys(e: KeyboardEvent): void {
    if ((mod(e) && e.key === 'Enter') || (mod(e) && e.key.toLowerCase() === 's')) {
      e.preventDefault();
      void save();
    }
  }

  // ------------------------------------------------------------- wiring

  function pageKeys(e: KeyboardEvent): void {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open], rux-dialog[open]')) return;
    if (e.key === 'Escape') {
      if (st.draft) void cancel();
      else if (st.selected && !typing(e)) void select(null);
      return;
    }
    if (typing(e) || st.draft) return;
    const key = e.key.toLowerCase();
    if (key === 'n') {
      e.preventDefault();
      void startNew(st.type === 'all' ? 'login' : st.type);
    } else if (key === 'e') {
      const item = st.selected ? vault.items.get(st.selected) : undefined;
      if (item && !item.deleted) {
        e.preventDefault();
        edit(item);
      }
    } else if (key === 'arrowdown' || key === 'arrowup') {
      e.preventDefault();
      step(key === 'arrowdown' ? 1 : -1);
    }
  }

  function intent(): void {
    const hash = decodeURIComponent(location.hash.slice(1));
    if (hash.startsWith('new-')) {
      const type = hash.slice(4) as ItemType;
      setHash('');
      if (type in TYPE) void startNew(type);
    } else if (hash && hash !== st.selected) {
      const item = vault.items.get(hash);
      // Before the vault has loaded, trust the address; an unknown id clears itself later.
      if (item || !vault.loaded) {
        st.trash = !!item?.deleted;
        void select(hash);
      } else setHash('');
    }
  }

  const sized = new ResizeObserver(() => {
    const body = listPane.querySelector('.pane-body');
    if (body && body.clientHeight !== st.viewport) {
      st.viewport = body.clientHeight;
      drawList();
    }
  });
  sized.observe(listPane);

  const unwatch = vault.watch(() => {
    const open = st.selected ? vault.items.get(st.selected) : undefined;
    if (open && st.history && st.history !== 'loading' && st.history.current !== open.version) st.history = null;
    draw();
  });
  const guard = (e: BeforeUnloadEvent) => {
    if (st.draft?.dirty) e.preventDefault();
  };
  window.addEventListener('keydown', pageKeys);
  window.addEventListener('astronote:intent', intent);
  window.addEventListener('hashchange', intent);
  window.addEventListener('beforeunload', guard);

  intent();
  draw();

  return () => {
    unwatch();
    sized.disconnect();
    window.removeEventListener('keydown', pageKeys);
    window.removeEventListener('astronote:intent', intent);
    window.removeEventListener('hashchange', intent);
    window.removeEventListener('beforeunload', guard);
    render(nothing, listPane);
    render(nothing, detailPane);
  };
}
