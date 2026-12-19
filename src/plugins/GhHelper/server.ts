import { parsePrStatus, type PrRef, type PrStatus } from './pr.ts';

export type ServerSocket = {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
};

export type ServerSocketFactory = (url: string) => ServerSocket;

type ServerLog = (message: string, detail?: unknown) => void;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

export function serverSocketUrl(baseUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  else return null;
  parsed.search = '';
  parsed.hash = '';
  parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}/ws`;
  return parsed.href;
}

function defaultSocketFactory(url: string): ServerSocket {
  const Ctor = (globalThis as unknown as {
    WebSocket?: new (socketUrl: string) => unknown;
  }).WebSocket;
  if (typeof Ctor !== 'function') throw new Error('WebSocket is not available.');
  return new Ctor(url) as ServerSocket;
}

export class ServerWebSocketClient {
  private readonly url: string | null;
  private readonly token: string;
  private readonly onStatuses: (statuses: Record<string, PrStatus>) => void;
  private readonly log: ServerLog;
  private readonly socketFactory: ServerSocketFactory;
  private readonly watches = new Map<string, readonly PrRef[]>();
  private socket: ServerSocket | null = null;
  private authenticated = false;
  private stopped = false;
  private fatalAuth = false;
  private reconnectTimer: number | NodeJS.Timeout | null = null;
  private reconnectDelayMs = RECONNECT_MIN_MS;

  constructor(
    baseUrl: string,
    token: string,
    onStatuses: (statuses: Record<string, PrStatus>) => void,
    log: ServerLog = () => {},
    socketFactory: ServerSocketFactory = defaultSocketFactory,
  ) {
    this.url = serverSocketUrl(baseUrl);
    this.token = token.trim();
    this.onStatuses = onStatuses;
    this.log = log;
    this.socketFactory = socketFactory;
  }

  watch(key: string, prs: readonly PrRef[]): () => void {
    this.watches.set(key, prs);
    this.ensureConnected();
    this.sendWatch();
    return () => {
      if (!this.watches.delete(key)) return;
      this.sendWatch();
    };
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    this.authenticated = false;
    this.watches.clear();
    if (socket) {
      try {
        socket.close();
      } catch {}
    }
  }

  private ensureConnected() {
    if (this.stopped || this.fatalAuth || this.socket || this.watches.size === 0) return;
    if (!this.url) {
      this.log('Server PR lookup failed:', 'Invalid server URL.');
      return;
    }
    let socket: ServerSocket;
    try {
      socket = this.socketFactory(this.url);
    } catch (error) {
      this.log(
        'Server PR lookup failed:',
        error instanceof Error ? error.message : error,
      );
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.authenticated = false;

    socket.addEventListener('open', () => {
      if (this.socket !== socket) return;
      this.sendRaw({ type: 'auth', token: this.token });
    });
    socket.addEventListener('message', (event) => {
      if (this.socket !== socket) return;
      this.handleMessage(socket, event);
    });
    socket.addEventListener('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.authenticated = false;
      if (!this.stopped && !this.fatalAuth) this.scheduleReconnect();
    });
    socket.addEventListener('error', () => {});
  }

  private handleMessage(socket: ServerSocket, event: unknown) {
    const data =
      isObject(event) && typeof event.data === 'string' ? event.data : null;
    if (data === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (!isObject(parsed)) return;

    if (parsed.type === 'auth') {
      if (parsed.ok === true) {
        this.authenticated = true;
        this.reconnectDelayMs = RECONNECT_MIN_MS;
        this.sendWatch();
      }
      return;
    }

    if (parsed.type === 'statuses') {
      if (!this.authenticated || !isObject(parsed.statuses)) return;
      const statuses: Record<string, PrStatus> = {};
      for (const [key, value] of Object.entries(parsed.statuses)) {
        const status = parsePrStatus(value);
        if (status) statuses[key] = status;
      }
      if (Object.keys(statuses).length) this.onStatuses(statuses);
      return;
    }

    if (parsed.type === 'error') {
      const reason = typeof parsed.reason === 'string' ? parsed.reason : '';
      const message =
        typeof parsed.message === 'string' && parsed.message
          ? parsed.message
          : reason || 'Server rejected the WebSocket request.';
      if (reason === 'unauthorized') {
        this.fatalAuth = true;
        this.log('Server rejected auth token:', message);
        try {
          socket.close();
        } catch {}
      } else {
        this.log('Server PR lookup failed:', message);
      }
    }
  }

  private sendWatch() {
    const socket = this.socket;
    if (!socket || !this.authenticated || socket.readyState !== 1) return;
    const seen = new Set<string>();
    const prs: PrRef[] = [];
    for (const list of this.watches.values()) {
      for (const pr of list) {
        if (seen.has(pr.key)) continue;
        seen.add(pr.key);
        prs.push(pr);
      }
    }
    this.sendRaw({
      type: 'watch',
      prs: prs.map((pr) => ({
        host: pr.host,
        owner: pr.owner,
        repo: pr.repo,
        number: pr.number,
      })),
    });
  }

  private sendRaw(payload: unknown) {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch (error) {
      this.log(
        'Server PR lookup failed:',
        error instanceof Error ? error.message : error,
      );
    }
  }

  private scheduleReconnect() {
    if (this.stopped || this.fatalAuth || this.reconnectTimer !== null) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureConnected();
    }, delay);
  }
}
