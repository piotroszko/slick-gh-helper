import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ServerWebSocketClient,
  serverSocketUrl,
  type ServerSocket,
  type ServerSocketFactory,
} from './server.ts';
import type { PrRef, PrStatus } from './pr.ts';

function pr(owner: string, repo: string, number: number, host = 'github.com'): PrRef {
  return {
    url: `https://${host}/${owner}/${repo}/pull/${number}`,
    host,
    owner,
    repo,
    number,
    key: `${host}/${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`,
    repoKey: `${host}/${owner.toLowerCase()}/${repo.toLowerCase()}`,
  };
}

class FakeSocket implements ServerSocket {
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  closed = false;
  readonly url: string;
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string) {
    assert.equal(this.readyState, 1, 'send requires an open socket');
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closed = true;
    this.emit('close', {});
  }

  open() {
    this.readyState = 1;
    this.emit('open', {});
  }

  message(payload: unknown) {
    this.emit('message', { data: JSON.stringify(payload) });
  }

  private emit(type: string, event: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function fakeSockets(): { sockets: FakeSocket[]; factory: ServerSocketFactory } {
  const sockets: FakeSocket[] = [];
  return {
    sockets,
    factory: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
  };
}

test('serverSocketUrl maps HTTP URLs to WebSocket URLs', () => {
  assert.equal(
    serverSocketUrl('http://localhost:47822'),
    'ws://localhost:47822/ws',
  );
  assert.equal(
    serverSocketUrl('https://gh-helper.example.com/base/'),
    'wss://gh-helper.example.com/base/ws',
  );
  assert.equal(serverSocketUrl('ftp://localhost'), null);
  assert.equal(serverSocketUrl('not a url'), null);
});

test('ServerWebSocketClient authenticates, batches watched PRs, and parses pushed statuses', () => {
  const { sockets, factory } = fakeSockets();
  const updates: Record<string, PrStatus>[] = [];
  const logs: unknown[][] = [];
  const client = new ServerWebSocketClient(
    'http://localhost:47822/',
    ' secret-token ',
    (statuses) => updates.push(statuses),
    (...args) => logs.push(args),
    factory,
  );

  const first = pr('acme', 'app', 1);
  const second = pr('other', 'repo', 2);
  const removeFirst = client.watch('message-1', [first]);
  assert.equal(sockets.length, 1);
  const socket = sockets[0]!;
  assert.equal(socket.url, 'ws://localhost:47822/ws');
  assert.deepEqual(socket.sent, []);

  socket.open();
  assert.deepEqual(socket.sent, [{ type: 'auth', token: 'secret-token' }]);

  const removeSecond = client.watch('message-2', [first, second]);
  assert.equal(socket.sent.length, 1, 'watch waits for auth success');

  socket.message({ type: 'auth', ok: true });
  assert.deepEqual(socket.sent[1], {
    type: 'watch',
    prs: [
      { host: 'github.com', owner: 'acme', repo: 'app', number: 1 },
      { host: 'github.com', owner: 'other', repo: 'repo', number: 2 },
    ],
  });

  socket.message({
    type: 'statuses',
    statuses: {
      'github.com/acme/app#1': {
        state: 'open',
        merged: false,
        approvals: 2,
        branch: 'main',
        sourceBranch: 'feature/foo',
      },
      'github.com/other/repo#2': { state: 'bogus' },
      'github.com/other/repo#3': { state: 'merged', merged: true, approvals: 0 },
    },
  });
  assert.deepEqual(updates, [
    {
      'github.com/acme/app#1': {
        state: 'open',
        merged: false,
        approvals: 2,
        branch: 'main',
        sourceBranch: 'feature/foo',
      },
      'github.com/other/repo#3': {
        state: 'merged',
        merged: true,
        approvals: 0,
      },
    },
  ]);

  removeFirst();
  assert.deepEqual(socket.sent[2], {
    type: 'watch',
    prs: [
      { host: 'github.com', owner: 'acme', repo: 'app', number: 1 },
      { host: 'github.com', owner: 'other', repo: 'repo', number: 2 },
    ],
  });
  removeSecond();
  assert.deepEqual(socket.sent[3], { type: 'watch', prs: [] });

  client.stop();
  assert.equal(socket.closed, true);
  assert.deepEqual(logs, []);
});

test('ServerWebSocketClient handles invalid URLs and fatal auth errors', () => {
  const logs: unknown[][] = [];
  const invalid = new ServerWebSocketClient(
    'ftp://localhost',
    'token',
    () => {},
    (...args) => logs.push(args),
    () => {
      throw new Error('should not connect');
    },
  );
  invalid.watch('message', [pr('acme', 'app', 1)]);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]![1], 'Invalid server URL.');
  invalid.stop();

  const { sockets, factory } = fakeSockets();
  const authLogs: unknown[][] = [];
  const rejected = new ServerWebSocketClient(
    'http://localhost:47822',
    'wrong',
    () => {},
    (...args) => authLogs.push(args),
    factory,
  );
  rejected.watch('message', [pr('acme', 'app', 1)]);
  const socket = sockets[0]!;
  socket.open();
  socket.message({
    type: 'error',
    reason: 'unauthorized',
    message: 'Invalid or missing server token.',
  });
  assert.equal(socket.closed, true);
  assert.equal(authLogs.length, 1);
  assert.match(String(authLogs[0]![0]), /rejected auth token/i);

  rejected.watch('another', [pr('acme', 'app', 2)]);
  assert.equal(sockets.length, 1, 'fatal auth errors do not reconnect');
  rejected.stop();
});

test('ServerWebSocketClient ignores responses before authentication', () => {
  const { sockets, factory } = fakeSockets();
  let called = false;
  const client = new ServerWebSocketClient(
    'http://localhost:47822',
    'token',
    () => {
      called = true;
    },
    () => {},
    factory,
  );
  client.watch('message', [pr('acme', 'app', 1)]);
  const socket = sockets[0]!;
  socket.message({
    type: 'statuses',
    statuses: {
      'github.com/acme/app#1': { state: 'open', merged: false, approvals: 1 },
    },
  });
  assert.equal(called, false);
  client.stop();
});
