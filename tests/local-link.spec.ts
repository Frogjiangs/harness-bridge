// @vitest-environment node
import {
  createCipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  connectLocal,
  DEFAULT_LINK_NAME,
  listenLocal,
  LocalLinkError,
  resolveLocalLinkPath,
  type ListenLocalOptions,
  type LocalLinkLimits,
  type LocalListener,
} from '../src/local-link.ts';

const PROTOCOL = 'hb-local-link/1';
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** Every test gets its own throwaway channel; the real default channel is never opened. */
function testName(): string {
  return `hb-test-${process.pid}-${randomBytes(6).toString('hex')}`;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await sleep(5);
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<LocalLinkError> {
  const err = await promise.then(
    () => {
      throw new Error(`expected ${code}, but it succeeded`);
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(LocalLinkError);
  expect((err as LocalLinkError).code).toBe(code);
  return err as LocalLinkError;
}

interface Harness {
  name: string;
  listener: LocalListener;
  pairs: Array<{ id: string; code: string }>;
  calls: Array<{ peerId: string; body: unknown }>;
  gone: string[];
}

async function startListener(
  overrides: Partial<ListenLocalOptions> = {},
  limits?: Partial<LocalLinkLimits>,
): Promise<Harness> {
  const name = overrides.name ?? testName();
  const pairs: Harness['pairs'] = [];
  const calls: Harness['calls'] = [];
  const gone: string[] = [];
  const onPair = overrides.onPair ?? (async () => true); // test owner who always clicks "allow"
  const handle = overrides.handle ?? (async (_peerId: string, body: unknown) => ({ echo: body }));
  const listener = await listenLocal(
    {
      name,
      onPair: (peer) => {
        pairs.push(peer);
        return onPair(peer);
      },
      handle: (peerId, body) => {
        calls.push({ peerId, body });
        return handle(peerId, body);
      },
      onDisconnect: (id) => {
        gone.push(id);
      },
    },
    limits,
  );
  cleanups.push(() => listener.close());
  return { name, listener, pairs, calls, gone };
}

async function pair(h: Harness, timeoutMs = 5000): Promise<{ conn: Awaited<ReturnType<typeof connectLocal>>; codes: string[] }> {
  const codes: string[] = [];
  const conn = await connectLocal({ name: h.name, onCode: (code) => codes.push(code), timeoutMs });
  cleanups.push(() => conn.close());
  return { conn, codes };
}

/** A raw socket speaking the wire format by hand, for attacks the real client never makes. */
class RawPeer {
  #buffer = Buffer.alloc(0);
  #closed = false;
  readonly closed: Promise<void>;

  private constructor(readonly socket: Socket) {
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
    });
    this.closed = new Promise((resolve) =>
      socket.once('close', () => {
        this.#closed = true;
        resolve();
      }),
    );
  }

  static connect(path: string): Promise<RawPeer> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ path });
      socket.once('connect', () => {
        const peer = new RawPeer(socket);
        cleanups.push(() => socket.destroy());
        resolve(peer);
      });
      socket.once('error', reject);
    });
  }

  async frame(ms = 3000): Promise<Buffer> {
    const until = Date.now() + ms;
    for (;;) {
      if (this.#buffer.length >= 4) {
        const length = this.#buffer.readUInt32BE(0);
        if (this.#buffer.length >= 4 + length) {
          const payload = this.#buffer.subarray(4, 4 + length);
          this.#buffer = this.#buffer.subarray(4 + length);
          return payload;
        }
      }
      if (this.#closed) throw new Error('raw peer was closed');
      if (Date.now() > until) throw new Error('no frame in time');
      await sleep(5);
    }
  }

  async json(): Promise<Record<string, string>> {
    return JSON.parse((await this.frame()).toString('utf8')) as Record<string, string>;
  }

  send(payload: Buffer): void {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(payload.length, 0);
    this.socket.write(Buffer.concat([head, payload]));
  }

  sendJson(value: unknown): void {
    this.send(Buffer.from(JSON.stringify(value), 'utf8'));
  }
}

async function droppedWithin(peer: RawPeer, ms: number): Promise<void> {
  await Promise.race([
    peer.closed,
    sleep(ms).then(() => {
      throw new Error('the listener did not drop the connection');
    }),
  ]);
}

/** Independent re-implementation of the handshake from the protocol description. */
async function handshakeByHand(h: Harness): Promise<{ peer: RawPeer; seal: (message: unknown) => Buffer; code: string; commitOk: boolean }> {
  const peer = await RawPeer.connect(resolveLocalLinkPath(h.name));
  const opening = await peer.json();
  expect(opening.t).toBe('commit');
  const commit = Buffer.from(opening.c ?? '', 'base64url');
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const pubText = String(publicKey.export({ format: 'jwk' }).x);
  const pub = Buffer.from(pubText, 'base64url');
  const nonce = randomBytes(32);
  peer.sendJson({ t: 'hello', v: 1, pub: pubText, n: nonce.toString('base64url') });
  const reveal = await peer.json();
  const serverPub = Buffer.from(reveal.pub ?? '', 'base64url');
  const serverNonce = Buffer.from(reveal.n ?? '', 'base64url');
  const commitOk = createHash('sha256').update(`${PROTOCOL}|commit|`).update(serverPub).update(serverNonce).digest().equals(commit);
  const shared = diffieHellman({
    privateKey,
    publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: reveal.pub ?? '' }, format: 'jwk' }),
  });
  const transcript = createHash('sha256')
    .update(`${PROTOCOL}|transcript|${h.name}|`)
    .update(commit)
    .update(pub)
    .update(nonce)
    .update(serverPub)
    .update(serverNonce)
    .digest();
  const keys = Buffer.from(hkdfSync('sha256', shared, transcript, `${PROTOCOL}|keys`, 64));
  const sas = Buffer.from(hkdfSync('sha256', shared, transcript, `${PROTOCOL}|code`, 8));
  const code = (sas.readBigUInt64BE(0) % 1_000_000n).toString().padStart(6, '0');
  const c2s = keys.subarray(0, 32);
  let seq = 0n;
  const seal = (message: unknown): Buffer => {
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64BE(seq, 4);
    seq += 1n;
    const cipher = createCipheriv('aes-256-gcm', c2s, iv, { authTagLength: 16 });
    return Buffer.concat([cipher.update(Buffer.from(JSON.stringify(message), 'utf8')), cipher.final(), cipher.getAuthTag()]);
  };
  return { peer, seal, code, commitOk };
}

describe('local-link pairing', () => {
  it('opens nothing until the owner approves, and both sides show the same code', async () => {
    const approve = deferred<boolean>();
    const h = await startListener({ onPair: () => approve.promise });
    const codes: string[] = [];
    let settled = false;
    const pending = connectLocal({ name: h.name, onCode: (code) => codes.push(code), timeoutMs: 5000 }).finally(() => {
      settled = true;
    });
    await waitFor(() => h.pairs.length === 1);
    await sleep(50);
    expect(settled).toBe(false);
    expect(h.calls).toHaveLength(0);
    expect(codes).toEqual([h.pairs[0]?.code]);
    expect(codes[0]).toMatch(/^\d{6}$/);

    approve.resolve(true);
    const conn = await pending;
    cleanups.push(() => conn.close());
    const results = await Promise.all([conn.request({ n: 1 }), conn.request('two'), conn.request(null), conn.request([1, 2, 3])]);
    expect(results).toEqual([{ echo: { n: 1 } }, { echo: 'two' }, { echo: null }, { echo: [1, 2, 3] }]);
    expect(h.calls.map((call) => call.peerId)).toEqual(Array(4).fill(h.pairs[0]?.id));

    conn.close();
    await waitFor(() => h.gone.length === 1);
    expect(h.gone).toEqual([h.pairs[0]?.id]);
    await rejectsWith(conn.request('after close'), 'E_LINK_CLOSED');
    expect(h.calls).toHaveLength(4);
  });

  it('uses a fresh handshake, peer id and code for every connection', async () => {
    const h = await startListener();
    const a = await pair(h);
    const b = await pair(h);
    expect(h.pairs).toHaveLength(2);
    expect(h.pairs[0]?.id).not.toBe(h.pairs[1]?.id);
    expect(a.codes).toEqual([h.pairs[0]?.code]);
    expect(b.codes).toEqual([h.pairs[1]?.code]);
    expect(await a.conn.request('a')).toEqual({ echo: 'a' });
    expect(await b.conn.request('b')).toEqual({ echo: 'b' });
    expect(h.calls).toEqual([
      { peerId: h.pairs[0]?.id, body: 'a' },
      { peerId: h.pairs[1]?.id, body: 'b' },
    ]);
  });

  it.each([
    ['false', async () => false],
    ['a rejected promise', async () => Promise.reject(new Error('owner closed the dialog'))],
    ['a truthy non-boolean', async () => 'yes' as unknown as boolean],
    ['a synchronous throw', () => {
      throw new Error('prompt crashed');
    }],
  ])('treats onPair answering %s as a rejection', async (_label, answer) => {
    const h = await startListener({ onPair: answer as ListenLocalOptions['onPair'] });
    await rejectsWith(connectLocal({ name: h.name, onCode: () => undefined, timeoutMs: 5000 }), 'E_LINK_REJECTED');
    await waitFor(() => h.gone.length === 1);
    expect(h.gone).toEqual([h.pairs[0]?.id]);
    expect(h.calls).toHaveLength(0);
  });

  it('rejects when the owner does not answer before the pairing deadline', async () => {
    const h = await startListener({ onPair: () => new Promise<boolean>(() => undefined) }, { pairTimeoutMs: 150 });
    const err = await rejectsWith(connectLocal({ name: h.name, onCode: () => undefined, timeoutMs: 5000 }), 'E_LINK_REJECTED');
    expect(err.message).toMatch(/in time/);
    await waitFor(() => h.gone.length === 1);
    expect(h.calls).toHaveLength(0);
  });

  it('cancels a waiting pairing on client timeout or abort; a late approval opens nothing', async () => {
    const approvals: Array<(ok: boolean) => void> = [];
    const h = await startListener({ onPair: () => new Promise<boolean>((resolve) => approvals.push(resolve)) });
    await rejectsWith(connectLocal({ name: h.name, onCode: () => undefined, timeoutMs: 200 }), 'E_LINK_TIMEOUT');

    const controller = new AbortController();
    const cancelled = connectLocal({ name: h.name, onCode: () => undefined, timeoutMs: 5000, signal: controller.signal });
    await waitFor(() => h.pairs.length === 2);
    controller.abort();
    await rejectsWith(cancelled, 'E_LINK_CANCELLED');

    await waitFor(() => h.gone.length === 2);
    expect(h.gone).toEqual([h.pairs[0]?.id, h.pairs[1]?.id]);
    for (const approveLate of approvals) approveLate(true);
    await sleep(100);
    expect(h.calls).toHaveLength(0);
  });

  it('refuses a listener whose key does not match its commitment, before any code is shown', async () => {
    const name = testName();
    const path = resolveLocalLinkPath(name);
    if (process.platform !== 'win32') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fake = createServer((socket) => {
      socket.on('error', () => undefined);
      const send = (value: unknown): void => {
        const body = Buffer.from(JSON.stringify(value), 'utf8');
        const head = Buffer.alloc(4);
        head.writeUInt32BE(body.length, 0);
        socket.write(Buffer.concat([head, body]));
      };
      send({ t: 'commit', v: 1, c: randomBytes(32).toString('base64url') });
      socket.once('data', () => {
        const { publicKey } = generateKeyPairSync('x25519');
        send({ t: 'reveal', v: 1, pub: publicKey.export({ format: 'jwk' }).x, n: randomBytes(32).toString('base64url') });
      });
    });
    await new Promise<void>((resolve) => fake.listen(path, resolve));
    cleanups.push(() => new Promise<void>((resolve) => fake.close(() => resolve())));
    const codes: string[] = [];
    await rejectsWith(connectLocal({ name, onCode: (code) => codes.push(code), timeoutMs: 3000 }), 'E_LINK_PROTOCOL');
    expect(codes).toEqual([]);
  });
});

describe('local-link guarantees against a hostile local client', () => {
  it('drops a peer that sends a request before approval, even if the owner approves afterwards', async () => {
    const approve = deferred<boolean>();
    const h = await startListener({ onPair: () => approve.promise });
    const evil = await handshakeByHand(h);
    expect(evil.commitOk).toBe(true);
    evil.peer.send(evil.seal({ t: 'ready' }));
    await waitFor(() => h.pairs.length === 1);
    expect(h.pairs[0]?.code).toBe(evil.code); // independent derivation agrees with the listener

    evil.peer.send(evil.seal({ t: 'req', id: 1, body: 'sneak in before approval' }));
    await droppedWithin(evil.peer, 2000);
    approve.resolve(true);
    await sleep(50);
    expect(h.calls).toHaveLength(0);
    expect(h.gone).toEqual([h.pairs[0]?.id]);
  });

  it('drops tampered and replayed encrypted frames', async () => {
    const h = await startListener();
    const tampered = await handshakeByHand(h);
    const bad = tampered.seal({ t: 'ready' });
    bad[bad.length - 1] ^= 0x01;
    tampered.peer.send(bad);
    await droppedWithin(tampered.peer, 2000);
    expect(h.pairs).toHaveLength(0);

    const replay = await handshakeByHand(h);
    replay.peer.send(replay.seal({ t: 'ready' }));
    await replay.peer.frame(); // E{accept}
    const request = replay.seal({ t: 'req', id: 1, body: 'once' });
    replay.peer.send(request);
    replay.peer.send(request);
    await droppedWithin(replay.peer, 2000);
    expect(h.calls).toEqual([{ peerId: h.pairs[0]?.id, body: 'once' }]);
  });

  it('drops silent, malformed or handshake-skipping connections without asking the owner', async () => {
    const h = await startListener({}, { handshakeTimeoutMs: 150 });
    const path = resolveLocalLinkPath(h.name);
    const silent = await RawPeer.connect(path);
    const junk = await RawPeer.connect(path);
    const skipper = await RawPeer.connect(path);
    junk.send(Buffer.from('not json at all', 'utf8'));
    skipper.sendJson({ t: 'req', id: 1, body: 'skip the handshake' });
    await Promise.all([droppedWithin(silent, 2000), droppedWithin(junk, 2000), droppedWithin(skipper, 2000)]);
    expect(h.pairs).toHaveLength(0);
    expect(h.calls).toHaveLength(0);
    expect(h.gone).toHaveLength(0);
  });
});

describe('local-link requests, limits and revocation', () => {
  it('revokes an approved peer at once: in-flight and later requests fail, handle is never reached again', async () => {
    const release = deferred<unknown>();
    const h = await startListener({ handle: async (_id, body) => (body === 'slow' ? release.promise : { echo: body }) });
    const { conn } = await pair(h);
    expect(await conn.request('fast')).toEqual({ echo: 'fast' });
    const inFlight = conn.request('slow');
    await waitFor(() => h.calls.length === 2);

    h.listener.disconnect(h.pairs[0]?.id ?? '');
    await rejectsWith(inFlight, 'E_LINK_REVOKED');
    release.resolve('too late');
    await rejectsWith(conn.request('again'), 'E_LINK_REVOKED');
    await waitFor(() => h.gone.length === 1);
    await sleep(50);
    expect(h.calls).toHaveLength(2);
    expect(h.gone).toEqual([h.pairs[0]?.id]);
  });

  it('returns handle() failures as E_LINK_REMOTE and keeps the link usable', async () => {
    const h = await startListener({
      handle: async (_id, body) => {
        if (body === 'bad') throw Object.assign(new Error('command not allowed'), { code: 'NOT_ALLOWED' });
        return { echo: body };
      },
    });
    const { conn } = await pair(h);
    const err = await rejectsWith(conn.request('bad'), 'E_LINK_REMOTE');
    expect(err.message).toBe('command not allowed');
    expect(err.remoteCode).toBe('NOT_ALLOWED');
    expect(await conn.request('ok')).toEqual({ echo: 'ok' });
  });

  it('answers E_LINK_BUSY past the per-peer concurrency cap', async () => {
    const release = deferred<unknown>();
    const h = await startListener({ handle: () => release.promise }, { maxInFlight: 1 });
    const { conn } = await pair(h);
    const first = conn.request('first');
    await waitFor(() => h.calls.length === 1);
    await rejectsWith(conn.request('second'), 'E_LINK_BUSY');
    release.resolve('done');
    expect(await first).toBe('done');
    expect(h.calls).toHaveLength(1);
  });

  it('times out a slow request without breaking the link; the late reply is dropped', async () => {
    const h = await startListener({
      handle: async (_id, body) => {
        if (body === 'slow') await sleep(400);
        return { echo: body };
      },
    });
    const { conn } = await pair(h, 200);
    await rejectsWith(conn.request('slow'), 'E_LINK_TIMEOUT');
    await sleep(300);
    expect(await conn.request('fast')).toEqual({ echo: 'fast' });
  });

  it('enforces frame limits on both sides', async () => {
    const h = await startListener({}, { maxFrameBytes: 4096 });
    const { conn } = await pair(h);
    await rejectsWith(conn.request('x'.repeat(1024 * 1024 + 1)), 'E_LINK_FRAME'); // never leaves the client
    await rejectsWith(conn.request({ big: 10n }), 'E_LINK_FRAME'); // not JSON
    expect(await conn.request('small')).toEqual({ echo: 'small' });

    const before = h.calls.length;
    await rejectsWith(conn.request('y'.repeat(8192)), 'E_LINK_CLOSED'); // over the listener's cap
    expect(h.calls).toHaveLength(before);

    const raw = await RawPeer.connect(resolveLocalLinkPath(h.name));
    await raw.frame(); // commit
    const head = Buffer.alloc(4);
    head.writeUInt32BE(64 * 1024 * 1024, 0);
    raw.socket.write(head);
    await droppedWithin(raw, 2000);
    expect(h.pairs).toHaveLength(1);
  });

  it('close() drops every peer and frees the name for the next listener', async () => {
    const h = await startListener({ handle: () => new Promise(() => undefined) });
    const { conn } = await pair(h);
    const stuck = rejectsWith(conn.request('never answered'), 'E_LINK_CLOSED');
    await waitFor(() => h.calls.length === 1);
    await h.listener.close();
    expect(h.gone).toEqual([h.pairs[0]?.id]); // onDisconnect has run by the time close() resolves
    await stuck;

    const next = await startListener({ name: h.name });
    const second = await pair(next);
    expect(await second.conn.request(1)).toEqual({ echo: 1 });
  });
});

describe('local-link names and setup', () => {
  it('refuses a second listener on the same name and keeps the first one working', async () => {
    const h = await startListener();
    await rejectsWith(listenLocal({ name: h.name, onPair: async () => true, handle: async () => null }), 'E_LINK_IN_USE');
    const { conn } = await pair(h);
    expect(await conn.request('still mine')).toEqual({ echo: 'still mine' });
  });

  it('reports an unavailable link when nobody listens', async () => {
    await rejectsWith(connectLocal({ name: testName(), onCode: () => undefined, timeoutMs: 2000 }), 'E_LINK_UNAVAILABLE');
  });

  it('accepts only lowercase letters, digits and single hyphens as link names', async () => {
    expect(DEFAULT_LINK_NAME).toBe('harness-bridge');
    for (const bad of ['', 'Upper', 'has space', '../escape', 'a\\b', 'trailing-', '-leading', 'double--hyphen', 'dot.name', 'x'.repeat(65)]) {
      expect(() => resolveLocalLinkPath(bad)).toThrow(LocalLinkError);
      await rejectsWith(connectLocal({ name: bad, onCode: () => undefined }), 'E_LINK_NAME');
      await rejectsWith(listenLocal({ name: bad, onPair: async () => false, handle: async () => null }), 'E_LINK_NAME');
    }
    const path = resolveLocalLinkPath(testName());
    if (process.platform === 'win32') expect(path.startsWith('\\\\.\\pipe\\harness-bridge-link-v1-')).toBe(true);
    else expect(path.endsWith('.sock')).toBe(true);
  });

  it('never listens without an owner approval callback', async () => {
    const options = { name: testName(), handle: async () => null } as unknown as ListenLocalOptions;
    await rejectsWith(listenLocal(options), 'E_LINK_OPTIONS');
  });
});
