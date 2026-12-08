import type { LinkState } from '../client/rooms';
import type { ClientMsg, ServerMsg } from '../client/wire';
import { api, getBase, getToken } from './api';
import { randomId } from './bytes';

type Handler = (frame: ServerMsg) => void;

export class Live {
  link: LinkState = 'offline';
  clockOffset = 0;
  onLink: (state: LinkState) => void = () => {};
  onTakeOver: () => Promise<void> = async () => {};
  onYield: () => Promise<void> = async () => {};

  private ws: WebSocket | null = null;
  private stopped = false;
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private handlers = new Set<Handler>();
  private channel: BroadcastChannel | null = null;
  private releaseLock: (() => void) | null = null;
  private activating = false;
  private tabId = randomId();

  constructor(private uid: string) {}

  on(fn: Handler): () => void {
    this.handlers.add(fn);
    return () => void this.handlers.delete(fn);
  }

  now(): number {
    return Date.now() + this.clockOffset;
  }

  private setLink(state: LinkState): void {
    if (this.link === state) return;
    this.link = state;
    this.onLink(state);
  }

  async start(): Promise<void> {
    this.stopped = false;
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.onOnline);
      window.addEventListener('focus', this.onFocus);
    }
    if (typeof BroadcastChannel !== 'undefined' && typeof navigator !== 'undefined' && navigator.locks) {
      this.channel = new BroadcastChannel(`astronote-live-${this.uid}`);
      this.channel.onmessage = (e) => {
        if (e.data?.t === 'yield' && e.data.from !== this.tabId) void this.yieldToOtherTab();
      };
    }
    await this.activate(false);
  }

  private async activate(reload: boolean): Promise<void> {
    if (this.stopped || this.activating) return;
    if (this.channel && !this.releaseLock) {
      this.activating = true;
      try {
        this.channel.postMessage({ t: 'yield', from: this.tabId });
        await new Promise<void>((granted) => {
          void navigator.locks.request(`astronote-live-${this.uid}`, () => {
            granted();
            return new Promise<void>((release) => (this.releaseLock = release));
          });
        });
        if (this.stopped) return this.release();
        if (reload) await this.onTakeOver();
      } finally {
        this.activating = false;
      }
    }
    this.link = 'offline';
    this.connect();
  }

  private release(): void {
    this.releaseLock?.();
    this.releaseLock = null;
  }

  private async yieldToOtherTab(): Promise<void> {
    if (!this.releaseLock) return;
    this.disconnect();
    this.setLink('passive');
    await this.onYield();
    this.release();
  }

  private onOnline = () => {
    if (this.link === 'offline') this.connect();
  };

  private onFocus = () => {
    if (this.link === 'passive') void this.activate(true);
  };

  takeOver(): Promise<void> {
    return this.activate(true);
  }

  stop(): void {
    this.stopped = true;
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onOnline);
      window.removeEventListener('focus', this.onFocus);
    }
    this.disconnect();
    this.channel?.close();
    this.channel = null;
    this.release();
    this.setLink('offline');
  }

  private connect(): void {
    if (this.stopped || this.ws || this.link === 'passive') return;
    const token = getToken();
    if (!token) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.setLink('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${(getBase() || location.origin).replace(/^http/, 'ws')}/v1/ws`);
    } catch {
      return this.retryLater();
    }
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ t: 'auth', token } satisfies ClientMsg));
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      let frame: ServerMsg;
      try {
        frame = JSON.parse(e.data as string) as ServerMsg;
      } catch {
        return;
      }
      this.receive(frame);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.dropSocket();
      if (this.link !== 'passive') {
        this.setLink('offline');
        this.retryLater();
      }
    };
  }

  private receive(frame: ServerMsg): void {
    if (frame.t === 'ready') {
      this.clockOffset = frame.time - Date.now();
      this.attempts = 0;
      this.pingTimer = setInterval(() => this.ping(), 25_000);
      this.setLink('online');
    } else if (frame.t === 'pong') {
      if (this.pongTimer) clearTimeout(this.pongTimer);
      this.pongTimer = null;
      this.clockOffset = frame.time - Date.now();
    } else if (frame.t === 'replaced') {
      this.setLink('passive');
    } else if (frame.t === 'error') {
      void api('GET', '/me').catch(() => {});
    }
    for (const fn of this.handlers) fn(frame);
  }

  private dropSocket(): void {
    this.ws = null;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pingTimer = this.pongTimer = null;
  }

  private disconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.dropSocket();
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
  }

  reconnect(): void {
    if (this.link === 'passive') return;
    this.disconnect();
    this.link = 'offline';
    this.connect();
  }

  private retryLater(): void {
    if (this.stopped || this.reconnectTimer) return;
    const steps = [400, 1000, 2000, 5000, 10000, 15000];
    const wait = steps[Math.min(this.attempts++, steps.length - 1)] * (0.75 + Math.random() / 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
  }

  send(frame: ClientMsg): boolean {
    if (this.ws?.readyState !== 1) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  private ping(): void {
    if (!this.send({ t: 'ping', n: Date.now() })) return;
    this.pongTimer ??= setTimeout(() => {
      this.pongTimer = null;
      this.ws?.close();
    }, 10_000);
  }
}
