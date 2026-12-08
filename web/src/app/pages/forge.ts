import { api, ApiError, explain } from '../../lib/api';
import { session } from '../../lib/session';

interface Room {
  id: string;
  name: string;
  path: string;
  owner: boolean;
  ready: boolean;
  members: { id: string; username: string; owner: boolean }[];
}

interface Rooms {
  rooms: Room[];
  syncing: boolean;
}

interface Launch {
  origin: string;
  code: string;
}

export function mount(root: HTMLElement): () => void {
  const panel = root.querySelector<HTMLDetailsElement>('[data-forge-rooms]')!;
  const roomMessage = root.querySelector<HTMLElement>('[data-room-message]')!;
  const create = root.querySelector<HTMLFormElement>('[data-room-create]')!;
  const selected = root.querySelector<HTMLElement>('[data-room-selected]')!;
  const select = root.querySelector<HTMLSelectElement>('[data-room-select]')!;
  const invite = root.querySelector<HTMLFormElement>('[data-room-invite]')!;
  const members = root.querySelector<HTMLUListElement>('[data-room-members]')!;
  const open = root.querySelector<HTMLButtonElement>('[data-room-open]')!;
  const leave = root.querySelector<HTMLButtonElement>('[data-room-leave]')!;
  const status = root.querySelector<HTMLElement>('[data-forge-status]')!;
  const message = status.querySelector('p')!;
  const retry = root.querySelector<HTMLButtonElement>('[data-forge-retry]')!;
  const frame = root.querySelector<HTMLIFrameElement>('[data-forge-frame]')!;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const request = { signal };
  let data: Rooms = { rooms: [], syncing: false };
  let origin: string | undefined;
  let opened: string | undefined;
  let reloadNumber = 0;
  let loadingRoom = false;
  let refresh: ReturnType<typeof setTimeout>;
  let poll: ReturnType<typeof setTimeout>;

  function syncTheme(): void {
    if (origin) {
      const theme = document.documentElement.classList.contains('light-theme') ? 'light' : 'dark';
      frame.contentWindow?.postMessage({ type: 'astronote:forge-theme', theme }, origin);
    }
  }

  frame.addEventListener('load', syncTheme, { signal });
  const themeObserver = new MutationObserver(syncTheme);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

  function closeFrame(text: string): void {
    opened = undefined;
    clearTimeout(refresh);
    frame.hidden = true;
    frame.removeAttribute('src');
    status.hidden = false;
    message.textContent = text;
  }

  async function connect(room: Room, switchRoom: boolean): Promise<void> {
    if (loadingRoom) return;
    loadingRoom = true;
    retry.hidden = true;
    try {
      const launch = await api<Launch>('POST', '/forge/launch', undefined, request);
      const response = await fetch(new URL('/__wodge/session', launch.origin), {
        method: 'POST',
        body: new URLSearchParams({ code: launch.code }),
        credentials: 'include',
        redirect: 'error',
        signal,
      });
      if (!response.ok) throw new Error('Could not connect to Forgejo.');
      if (signal.aborted || !data.rooms.some(({ id }) => id === room.id)) return;
      if (switchRoom || origin !== launch.origin || frame.hidden) {
        origin = launch.origin;
        opened = room.id;
        frame.src = new URL(room.path, origin).href;
        status.hidden = true;
        frame.hidden = false;
        panel.open = false;
      }
      clearTimeout(refresh);
      refresh = setTimeout(() => void connect(room, false), 5 * 60_000);
    } catch (error) {
      if (signal.aborted) return;
      if (!switchRoom && !(error instanceof ApiError && error.status === 403)) {
        refresh = setTimeout(() => void connect(room, false), 10_000);
        return;
      }
      closeFrame(explain(error));
      retry.hidden = false;
    } finally {
      loadingRoom = false;
    }
  }

  function renderRoom(): void {
    const room = data.rooms.find(({ id }) => id === select.value);
    selected.hidden = !room;
    open.disabled = !room?.ready || data.syncing;
    invite.hidden = !room?.owner;
    leave.hidden = !room || room.owner;
    members.replaceChildren();
    if (!room) return;
    const me = session.unlocked?.me.uid;
    for (const member of room.members) {
      const row = document.createElement('li');
      row.textContent = member.owner ? `${member.username} (owner)` : member.username;
      if (room.owner && !member.owner && member.id !== me) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Remove';
        remove.setAttribute('aria-label', `Remove ${member.username}`);
        remove.addEventListener('click', () => {
          void changeMember(room, member.id, 'DELETE');
        }, { signal });
        row.append(remove);
      }
      members.append(row);
    }
  }

  async function reload(preferred = select.value): Promise<void> {
    const generation = ++reloadNumber;
    clearTimeout(poll);
    try {
      const updated = await api<Rooms>('GET', '/forge/rooms', undefined, request);
      if (signal.aborted || generation !== reloadNumber) return;
      if (JSON.stringify(data) !== JSON.stringify(updated) || select.value !== preferred) {
        data = updated;
        select.replaceChildren(...data.rooms.map(room => new Option(room.name, room.id)));
        if (data.rooms.some(room => room.id === preferred)) select.value = preferred;
        renderRoom();
      }
      roomMessage.textContent = data.syncing ? 'Applying room permissions…'
        : data.rooms.length ? '' : 'Create a room or ask its owner to add you.';
      if (opened && !data.rooms.some(({ id }) => id === opened)) {
        closeFrame('Your access to this room ended.');
        panel.open = true;
      }
    } catch (error) {
      if (!signal.aborted && generation === reloadNumber) roomMessage.textContent = explain(error);
    } finally {
      if (!signal.aborted && generation === reloadNumber) {
        poll = setTimeout(() => void reload(), data.syncing ? 1_000 : 5_000);
      }
    }
  }

  async function changeMember(room: Room, uid: string, method: 'PUT' | 'DELETE'): Promise<void> {
    try {
      await api(method, `/forge/rooms/${room.id}/members/${uid}`, undefined, request);
      await reload(room.id);
    } catch (error) {
      if (!signal.aborted) roomMessage.textContent = explain(error);
    }
  }

  create.addEventListener('submit', async event => {
    event.preventDefault();
    const button = create.querySelector('button')!;
    button.disabled = true;
    try {
      const repository = new FormData(create).get('repository');
      const room = await api<Room>('POST', '/forge/rooms', { repository }, request);
      create.reset();
      await reload(room.id);
    } catch (error) {
      if (!signal.aborted) roomMessage.textContent = explain(error);
    } finally {
      button.disabled = false;
    }
  }, { signal });

  invite.addEventListener('submit', async event => {
    event.preventDefault();
    const room = data.rooms.find(({ id }) => id === select.value);
    if (!room) return;
    const button = invite.querySelector('button')!;
    button.disabled = true;
    try {
      const username = new FormData(invite).get('username');
      const member = await api<{ id: string }>('POST', '/users/lookup', { username }, request);
      await changeMember(room, member.id, 'PUT');
      invite.reset();
    } catch (error) {
      if (!signal.aborted) roomMessage.textContent = explain(error);
    } finally {
      button.disabled = false;
    }
  }, { signal });

  function openRoom(): void {
    const room = data.rooms.find(({ id }) => id === select.value);
    if (room?.ready && !data.syncing) void connect(room, true);
  }

  select.addEventListener('change', renderRoom, { signal });
  open.addEventListener('click', openRoom, { signal });
  retry.addEventListener('click', openRoom, { signal });
  leave.addEventListener('click', () => {
    const room = data.rooms.find(({ id }) => id === select.value);
    const uid = session.unlocked?.me.uid;
    if (room && uid) void changeMember(room, uid, 'DELETE');
  }, { signal });
  void reload();

  return () => {
    lifetime.abort();
    clearTimeout(poll);
    themeObserver.disconnect();
    closeFrame('Choose a room to open its repository.');
    selected.hidden = true;
    panel.open = true;
  };
}
