// Messages: conversations on the left, the open one on the right.
//
// Drawn with React and shadcn/ui. It is mounted by main.ts like every other
// page, not as an Astro island: islands start from inline scripts, which the
// Content-Security-Policy does not allow.

import {
  ArrowLeftIcon,
  CheckCheckIcon,
  CheckIcon,
  CircleAlertIcon,
  ClockIcon,
  DownloadIcon,
  FileArchiveIcon,
  FileIcon,
  FileTextIcon,
  FilmIcon,
  ImageIcon,
  type LucideIcon,
  MusicIcon,
  PaperclipIcon,
  SendIcon,
  ShieldCheckIcon,
  Trash2Icon,
  UploadIcon,
  UserPlusIcon,
  XIcon,
} from 'lucide-react';
import { Fragment, type ReactNode, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from '@/components/ui/attachment';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Marker, MarkerContent } from '@/components/ui/marker';
import { Message, MessageContent, MessageFooter } from '@/components/ui/message';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { explain } from '../../lib/api';
import { b64, unb64 } from '../../lib/bytes';
import { type Transfer, fetchManifest, saveFile, transfers, watchTransfers } from '../../lib/files';
import type { ChatMessage, Contact, Messenger } from '../../lib/messaging';
import { type Services, services } from '../services';
import { setHash } from '../shell';
import { fail, fileIcon, fmtBytes, fmtClock, fmtDay, fmtShort, initials } from '../ui';
import { droppedFiles, transferLine } from './files';

const STATE_ICON: Record<NonNullable<ChatMessage['state']>, [icon: LucideIcon, label: string]> = {
  sending: [ClockIcon, 'Sending'],
  sent: [CheckIcon, 'Sent'],
  delivered: [CheckCheckIcon, 'Delivered'],
  failed: [CircleAlertIcon, 'Not sent'],
};

/** The shared helper names Astro UXDS icons; these are their counterparts. */
const FILE_ICON: Record<string, LucideIcon> = {
  image: ImageIcon,
  movie: FilmIcon,
  audiotrack: MusicIcon,
  description: FileTextIcon,
  archive: FileArchiveIcon,
};

const touch = (): boolean => matchMedia('(pointer: coarse)').matches;

async function downloadFile(m: ChatMessage): Promise<void> {
  if (!m.file) return;
  try {
    const ref = { id: m.file.id, key: unb64(m.file.key), own: false };
    await saveFile(ref, await fetchManifest(ref));
  } catch (e) {
    if ((e as Error)?.name !== 'AbortError') fail(`“${m.file.name}” could not be downloaded. ${explain(e)}`);
  }
}

// ------------------------------------------------------------------ list

function AddContact({ chat, onAdded }: { chat: Messenger; onAdded: (uid: string) => void }) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function add(): Promise<void> {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const contact = await chat.addContact(name);
      setName('');
      onAdded(contact.uid);
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="grid shrink-0 gap-2 border-b p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void add();
      }}
    >
      <div className="flex gap-2">
        <Input
          placeholder="Username to message"
          aria-label="Start a conversation by exact username"
          aria-invalid={!!error}
          aria-describedby={error ? 'add-contact-error' : undefined}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          data-search
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setError('');
          }}
        />
        <Button type="submit" disabled={busy}>
          <UserPlusIcon data-icon="inline-start" />
          Start
        </Button>
      </div>
      {error && (
        <p id="add-contact-error" role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}

function Conversations({ s, peer, onOpen }: { s: Services; peer: string | null; onOpen: (uid: string) => void }) {
  const { chat } = s;
  const people = chat.list();
  return (
    <>
      <AddContact chat={chat} onAdded={onOpen} />
      {chat.link === 'passive' && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/50 px-3 py-2 text-sm">
          Messages arrive in another tab of this browser.
          <Button size="sm" variant="outline" onClick={() => void chat.takeOver()}>
            Use this tab
          </Button>
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col overflow-auto overscroll-contain">
        {!chat.loaded ? (
          [0, 1, 2].map((i) => <Skeleton key={i} className="mx-3 mt-3 h-12 shrink-0" />)
        ) : people.length ? (
          <ul className="grid gap-1 p-2">
            {people.map((c) => (
              <li key={c.uid}>
                <button
                  type="button"
                  aria-current={c.uid === peer}
                  className="flex w-full cursor-pointer items-center gap-3 rounded-lg p-2 text-left text-sm outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=true]:bg-muted"
                  onClick={() => onOpen(c.uid)}
                >
                  <Avatar size="lg">
                    <AvatarFallback>{initials(c.displayName)}</AvatarFallback>
                  </Avatar>
                  <span className="grid min-w-0 flex-1">
                    <span className="truncate font-medium">{c.displayName}</span>
                    <span className="truncate text-muted-foreground">{c.last ? `${c.last.out ? 'You: ' : ''}${c.last.text}` : `@${c.username}`}</span>
                  </span>
                  <span className="grid justify-items-end gap-1 self-start text-xs text-muted-foreground">
                    {c.last ? fmtShort(c.last.ts) : ''}
                    {c.unread > 0 && <Badge aria-label={`${c.unread} unread`}>{c.unread > 99 ? '99+' : c.unread}</Badge>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No conversations yet</EmptyTitle>
              <EmptyDescription>
                Enter someone's exact username above to start one. Every message is encrypted separately for each of their browsers, so the
                server only passes on what it cannot read.
              </EmptyDescription>
              <EmptyDescription>
                Your username is <strong className="text-foreground">{s.u.me.username}</strong>.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- thread

function VerifyDialog({ chat, c }: { chat: Messenger; c: Contact }) {
  const [number, setNumber] = useState('');
  return (
    <Dialog
      onOpenChange={(open) => {
        if (open) void chat.safetyNumber(c.uid).then(setNumber);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <ShieldCheckIcon data-icon="inline-start" />
          <span className="max-[52rem]:sr-only">{c.verified ? 'Safety number' : 'Verify'}</span>
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Verify {c.displayName}</DialogTitle>
          <DialogDescription>
            Compare these numbers with {c.displayName} in person or on a call. If you both see the same numbers, nobody sits between you.
          </DialogDescription>
        </DialogHeader>
        <div
          role="group"
          aria-label="Safety number"
          className="grid grid-cols-3 justify-items-center gap-2 rounded-lg bg-muted p-4 font-mono text-xl tracking-wider select-text"
        >
          {number ? number.split(' ').map((g, i) => <span key={i}>{g}</span>) : <span>…</span>}
        </div>
        <p className="text-xs text-muted-foreground">The numbers come from both account keys. They change only if one of you makes a new account.</p>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Close</Button>
          </DialogClose>
          <DialogClose asChild>
            <Button disabled={!number} onClick={() => void chat.setVerified(c.uid, !c.verified)}>
              {c.verified ? 'Remove verification' : 'They match'}
            </Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({ c, onDelete }: { c: Contact; onDelete: () => void }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="ghost" size="icon-sm" title="Delete this conversation" aria-label="Delete this conversation">
          <Trash2Icon />
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete the conversation with {c.displayName}?</AlertDialogTitle>
          <AlertDialogDescription>
            The messages and the contact are removed from this browser. {c.displayName} keeps their copy.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onDelete}>
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <Marker className="justify-center py-2 text-center">
      <MarkerContent>{children}</MarkerContent>
    </Marker>
  );
}

function MessageRow({ m, onRetry }: { m: ChatMessage; onRetry: () => void }) {
  if (m.kind === 'notice') return <Note>{m.body}</Note>;
  const [StateIcon, stateLabel] = (m.out && m.state && STATE_ICON[m.state]) || [];
  const TypeIcon = (m.file && FILE_ICON[fileIcon(m.file.name, m.file.type)]) || FileIcon;
  const align = m.out ? 'end' : 'start';
  const failed = m.state === 'failed';
  return (
    <Message align={align}>
      <MessageContent className="gap-1">
        {m.file && (
          <Attachment state={failed ? 'error' : 'done'}>
            <AttachmentMedia>
              <TypeIcon />
            </AttachmentMedia>
            <AttachmentContent>
              <AttachmentTitle>{m.file.name}</AttachmentTitle>
              <AttachmentDescription>{fmtBytes(m.file.size)}</AttachmentDescription>
            </AttachmentContent>
            <AttachmentActions>
              <AttachmentAction size="icon-sm" title="Download" aria-label={`Download ${m.file.name}`} onClick={() => void downloadFile(m)}>
                <DownloadIcon />
              </AttachmentAction>
            </AttachmentActions>
          </Attachment>
        )}
        {m.body && (
          <Bubble align={align} variant={failed ? 'destructive' : m.out ? 'default' : 'muted'}>
            <BubbleContent className="whitespace-pre-wrap select-text">{m.body}</BubbleContent>
          </Bubble>
        )}
        <MessageFooter className="gap-1 px-1 font-normal">
          {fmtClock(m.ts)}
          {StateIcon && <StateIcon className="size-3.5" role="img" aria-label={stateLabel} />}
        </MessageFooter>
        {failed && (
          <div data-slot="message-error" className="flex flex-wrap items-center justify-end gap-x-2 px-1 text-xs text-destructive">
            {m.error ?? 'Not sent.'}
            <Button variant="link" size="xs" className="px-0" onClick={onRetry}>
              Try again
            </Button>
          </div>
        )}
      </MessageContent>
    </Message>
  );
}

function Uploads({ list }: { list: Transfer[] }) {
  return (
    <div className="grid shrink-0 gap-2 border-t p-3">
      {list.map((t) => (
        <Attachment key={t.id} state="uploading" size="sm" className="w-full">
          <AttachmentMedia>
            <UploadIcon />
          </AttachmentMedia>
          <AttachmentContent>
            <AttachmentTitle>{t.name}</AttachmentTitle>
            <AttachmentDescription>{transferLine(t)}</AttachmentDescription>
            <Progress className="mt-1" aria-label={`Uploading ${t.name}`} value={(t.done / Math.max(1, t.size)) * 100} />
          </AttachmentContent>
          <AttachmentActions>
            <AttachmentAction title="Cancel" aria-label={`Cancel uploading ${t.name}`} onClick={() => t.cancel()}>
              <XIcon />
            </AttachmentAction>
          </AttachmentActions>
        </Attachment>
      ))}
    </div>
  );
}

interface ComposerProps {
  c: Contact;
  drafts: Map<string, string>;
  onSend: (text: string) => void;
  onAttach: (files: Iterable<File>) => void;
}

function Composer({ c, drafts, onSend, onAttach }: ComposerProps) {
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);

  // A phone would cover the conversation with its keyboard.
  useEffect(() => {
    if (!touch()) box.current?.focus();
  }, []);

  function send(): void {
    const el = box.current;
    if (!el?.value.trim()) return;
    const text = el.value;
    el.value = '';
    el.style.height = '';
    drafts.delete(c.uid);
    onSend(text);
  }

  return (
    <div className="flex shrink-0 items-end gap-2 border-t p-3">
      <Button variant="ghost" size="icon-lg" title="Send a file" aria-label="Send a file" onClick={() => picker.current?.click()}>
        <PaperclipIcon />
      </Button>
      <Textarea
        ref={box}
        rows={1}
        className="max-h-40 min-h-9 resize-none"
        placeholder={`Message ${c.displayName}`}
        aria-label={`Message ${c.displayName}`}
        defaultValue={drafts.get(c.uid) ?? ''}
        onChange={(e) => {
          const el = e.target;
          drafts.set(c.uid, el.value);
          el.style.height = 'auto';
          el.style.height = `${Math.min(160, el.scrollHeight + 2)}px`;
        }}
        onKeyDown={(e) => {
          // Enter sends; Shift+Enter, and Enter on a phone keyboard, start a new line.
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !touch()) {
            e.preventDefault();
            send();
          }
        }}
      />
      <Button size="lg" onClick={send}>
        <SendIcon data-icon="inline-start" />
        Send
      </Button>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          onAttach([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
    </div>
  );
}

interface ThreadProps extends ComposerProps {
  chat: Messenger;
  uploading: Transfer[];
  onBack: () => void;
  onDelete: () => void;
}

/** One open conversation. Keyed by contact, so each starts at its newest message. */
function Thread({ chat, c, drafts, uploading, onSend, onAttach, onBack, onDelete }: ThreadProps) {
  const body = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const seen = useRef({ first: '', height: 0 });

  // Keep the reading position: stay at the bottom, or stay put when earlier messages are added above.
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    const first = chat.thread[0]?.id ?? '';
    if (atBottom.current) el.scrollTop = el.scrollHeight;
    else if (first !== seen.current.first) el.scrollTop += el.scrollHeight - seen.current.height;
    seen.current = { first, height: el.scrollHeight };
  });

  return (
    <>
      <header className="flex shrink-0 items-center gap-2 border-b p-3">
        <Button variant="ghost" size="icon" className="min-[52.01rem]:hidden" aria-label="Back to conversations" onClick={onBack}>
          <ArrowLeftIcon />
        </Button>
        <Avatar>
          <AvatarFallback>{initials(c.displayName)}</AvatarFallback>
        </Avatar>
        <div className="grid min-w-0 flex-1">
          <h1 className="truncate text-sm leading-tight font-medium tracking-normal">{c.displayName}</h1>
          <span className="truncate text-xs text-muted-foreground">@{c.username}</span>
        </div>
        {c.verified && <Badge variant="secondary">Verified</Badge>}
        <VerifyDialog chat={chat} c={c} />
        <DeleteDialog c={c} onDelete={onDelete} />
      </header>
      <div
        ref={body}
        data-thread
        className="min-h-0 flex-1 overflow-auto overscroll-contain [overflow-anchor:none]"
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          onAttach(droppedFiles(e.dataTransfer));
        }}
      >
        <div className="flex min-h-full flex-col justify-end gap-2 p-4">
          {chat.threadMore && (
            <Button variant="ghost" size="sm" className="self-center" onClick={() => void chat.loadEarlier()}>
              Show earlier messages
            </Button>
          )}
          {chat.thread.length === 0 && <Note>No messages yet. Say hello to {c.displayName}.</Note>}
          {chat.thread.map((m, i) => {
            const prev = chat.thread[i - 1];
            return (
              <Fragment key={m.id}>
                {(!prev || fmtDay(prev.ts) !== fmtDay(m.ts)) && (
                  <Marker variant="separator" className="py-2 text-xs">
                    <MarkerContent>{fmtDay(m.ts)}</MarkerContent>
                  </Marker>
                )}
                <MessageRow m={m} onRetry={() => void chat.retry(c.uid, m.id)} />
              </Fragment>
            );
          })}
        </div>
      </div>
      {uploading.length > 0 && <Uploads list={uploading} />}
      <Composer
        c={c}
        drafts={drafts}
        onAttach={onAttach}
        onSend={(text) => {
          atBottom.current = true;
          onSend(text);
        }}
      />
    </>
  );
}

// ------------------------------------------------------------------ page

function MessagesPage({ s }: { s: Services }) {
  const { chat, files } = s;
  // The messenger changes its own state in place and says when; draw again each time.
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const [peer, setPeer] = useState<string | null>(null);
  const [attaching, setAttaching] = useState(0);
  const current = useRef<string | null>(null);
  const drafts = useRef(new Map<string, string>());
  const list = useRef<HTMLElement>(null);

  async function open(uid: string | null): Promise<void> {
    if (uid === current.current) return;
    current.current = uid;
    setHash(uid ?? '');
    if (uid) await chat.openThread(uid);
    else chat.closeThread();
    setPeer(current.current);
  }

  function attach(uid: string, picked: Iterable<File>): void {
    for (const file of picked) {
      setAttaching((n) => n + 1);
      files
        .upload(file, { scope: 'transfer' })
        .then((f) => chat.sendFile(uid, { id: f.id, key: b64(f.key), name: f.name, size: f.size, type: f.type }))
        .catch((e) => {
          if ((e as Error)?.name !== 'AbortError') fail(`“${file.name}” was not sent. ${explain(e)}`);
        })
        .finally(() => setAttaching((n) => n - 1));
    }
  }

  // Everything used in here lives as long as the page, so it is wired up once.
  useEffect(() => {
    chat.attentive = () => document.visibilityState === 'visible' && document.hasFocus() && current.current !== null;
    const seen = () => {
      if (current.current && chat.attentive()) void chat.markRead(current.current);
    };
    const intent = () => {
      const hash = decodeURIComponent(location.hash.slice(1));
      if (hash === 'new') {
        setHash('');
        void open(null).then(() => setTimeout(() => list.current?.querySelector('input')?.focus(), 0));
      } else if (hash && chat.contacts.has(hash)) void open(hash);
      else if (hash && chat.loaded) setHash('');
    };
    const keys = (e: KeyboardEvent) => {
      // A dialog that closes on Escape marks the event as handled.
      if (e.key === 'Escape' && !e.defaultPrevented && current.current && !document.querySelector('dialog[open], rux-dialog[open]')) void open(null);
    };
    let wasLoaded = chat.loaded;
    const stopChat = chat.watch(() => {
      redraw();
      if (!wasLoaded && chat.loaded) {
        wasLoaded = true;
        intent();
      }
    });
    const stopTransfers = watchTransfers(redraw);
    window.addEventListener('focus', seen);
    window.addEventListener('astronote:intent', intent);
    window.addEventListener('hashchange', intent);
    window.addEventListener('keydown', keys);
    intent();
    return () => {
      stopChat();
      stopTransfers();
      window.removeEventListener('focus', seen);
      window.removeEventListener('astronote:intent', intent);
      window.removeEventListener('hashchange', intent);
      window.removeEventListener('keydown', keys);
    };
  }, []);

  const c = peer ? chat.contacts.get(peer) : undefined;
  const pane = 'flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border bg-card max-[52rem]:rounded-none max-[52rem]:border-0';
  return (
    <div
      data-ui
      className="grid h-full grid-cols-[minmax(18rem,24rem)_minmax(0,1fr)] gap-4 bg-background p-4 text-foreground max-[52rem]:grid-cols-1 max-[52rem]:p-0"
    >
      <section ref={list} aria-label="Conversations" className={cn(pane, c && 'max-[52rem]:hidden')}>
        <Conversations s={s} peer={peer} onOpen={(uid) => void open(uid)} />
      </section>
      <section aria-label="Conversation" className={cn(pane, !c && 'max-[52rem]:hidden')}>
        {c ? (
          <Thread
            key={c.uid}
            chat={chat}
            c={c}
            drafts={drafts.current}
            uploading={attaching ? transfers.filter((t) => t.kind === 'upload' && t.state === 'active') : []}
            onSend={(text) => void chat.sendText(c.uid, text)}
            onAttach={(picked) => attach(c.uid, picked)}
            onBack={() => void open(null)}
            onDelete={() => void chat.removeContact(c.uid).then(() => open(null))}
          />
        ) : (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>{chat.contacts.size ? 'Select a conversation' : 'Messages are end-to-end encrypted'}</EmptyTitle>
              <EmptyDescription>Only the browsers of the people in a conversation hold the keys. A new key is used for every message.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </section>
    </div>
  );
}

export function mount(root: HTMLElement): () => void {
  const s = services()!;
  const app = createRoot(root);
  app.render(<MessagesPage s={s} />);
  return () => {
    app.unmount();
    s.chat.attentive = () => false;
    s.chat.closeThread();
  };
}
