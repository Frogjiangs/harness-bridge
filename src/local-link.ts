/**
 * Restricted local link between two harnesses owned by the same person:
 * T3 connects with connectLocal(), the DSH Desktop plugin listens with listenLocal().
 *
 * Transport: a Windows named pipe (\\.\pipe\harness-bridge-link-v1-<user tag>-<name>) or a Unix
 * domain socket in ~/.harness-bridge/link-v1/ (0700 directory, 0600 socket), falling back
 * deterministically to a shorter private user directory (~/.hb, $XDG_RUNTIME_DIR/hb, or
 * $TMPDIR/hb-<user tag>) when the default path would exceed the 103-byte sun_path limit. Never
 * TCP; only node built-ins; nothing reads environment secrets, credentials or the desktop app's
 * own IPC.
 *
 * Handshake, fresh for every connection:
 *   L -> C  commit  {t:'commit', v:1, c: SHA256(pubL | nonceL)}   listener commits first, so a
 *   C -> L  hello   {t:'hello',  v:1, pub, n}                      man in the middle cannot steer
 *   L -> C  reveal  {t:'reveal', v:1, pub, n}   (C checks commit)  the short code
 *   both:   X25519 -> HKDF-SHA256(salt = transcript hash) -> one AES-256-GCM key per direction
 *           and a 6-digit code. C calls onCode(code) and sends E{ready}; L calls onPair({id, code}).
 *   Only an explicit `true` from onPair sends E{accept}; anything else (false, throw, timeout,
 *   non-boolean) sends E{bye} and closes. No frame reaches `handle` before accept.
 * Frames: uint32 BE length + payload; 1 KiB cap until paired, 1 MiB after. Encrypted frames use an
 * implicit per-direction counter nonce, so tampering, replay, loss or reordering fails
 * authentication and drops the link. disconnect(id) revokes a peer at once.
 *
 * Request lanes, per approved peer: a long poll (by default a `{kind:'wait'}` body with a non-zero
 * timeout; see defaultLocalLinkLane) parks in the `wait` lane (maxWaits); everything else uses the
 * `control` lane (maxInFlight). A parked wait never takes a control slot, so status, cancel and
 * health stay reachable however many waits are open; a request over its lane's cap gets
 * E_LINK_BUSY at once. E{accept} announces both caps as `lanes`; older peers ignore the field.
 * Either side may end an open link with E{bye, reason}; onDisconnect and the client's `closed`
 * report why a link ended.
 *
 * Minimal use:
 *   // DSH plugin (listener)
 *   const link = await listenLocal({
 *     name: 'harness-bridge',
 *     onPair: (peer) => askOwner(`Allow T3? Code ${peer.code}`), // resolve true only on a click
 *     handle: (peerId, body) => runAllowedCommand(peerId, body),  // session scope + allowlist
 *     onDisconnect: (peerId) => dropSession(peerId),
 *   });
 *   // T3 (client)
 *   const conn = await connectLocal({ name: 'harness-bridge', onCode: (code) => showCode(code) });
 *   const reply = await conn.request({ cmd: 'ping' });
 *   conn.close();
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { homedir, tmpdir, userInfo } from 'node:os';
import { isAbsolute, join, normalize } from 'node:path';

export const DEFAULT_LINK_NAME = 'harness-bridge';
export const DEFAULT_CONNECT_TIMEOUT_MS = 120_000;

/** Listener limits. Defaults are the safe production values; the optional second argument of
 * listenLocal may adjust them within fixed bounds, never disable them (tests tighten them; the
 * live desktop host gives the owner 10 minutes to confirm a pairing). */
export interface LocalLinkLimits {
  /** Connection opened -> client proved it holds the session keys. */
  handshakeTimeoutMs: number;
  /** Longest wait for onPair before the pairing counts as rejected. */
  pairTimeoutMs: number;
  /** Largest encrypted frame accepted or sent once paired (can only be lowered). */
  maxFrameBytes: number;
  /** Connections not yet approved, at once. Extra connections are dropped. */
  maxPending: number;
  /** Approved peers at once. */
  maxPeers: number;
  /** Concurrent control-lane handle() calls per peer (every request not in the wait lane); more get E_LINK_BUSY. */
  maxInFlight: number;
  /** Parked long polls per peer, in their own lane: they never take a control slot; more get E_LINK_BUSY. */
  maxWaits: number;
}

export const LOCAL_LINK_LIMITS: Readonly<LocalLinkLimits> = Object.freeze({
  handshakeTimeoutMs: 10_000,
  pairTimeoutMs: 120_000,
  maxFrameBytes: 1024 * 1024,
  maxPending: 4,
  maxPeers: 8,
  maxInFlight: 16,
  maxWaits: 8,
});

/** `wait`: a long poll that may park until an event or its own deadline. `control`: everything else. */
export type LocalLinkLane = 'control' | 'wait';

/** Request slots per lane that a listener announced on accept. */
export interface LocalLinkLanes {
  readonly control: number;
  readonly wait: number;
}

/**
 * Why an approved or announced link ended, as onDisconnect reports it:
 * - `client-closed`: the client said goodbye (an orderly close);
 * - `revoked` / `expired`: disconnect(id) / disconnect(id, 'expired');
 * - `closing`: the listener closed;
 * - `rejected` / `pair-timeout` / `busy`: the pairing was refused, unanswered, or found no peer slot;
 * - `protocol`: a protocol, size or authentication violation;
 * - `link-lost`: the connection dropped without a goodbye (crash, pipe failure, pairing aborted).
 */
export type LocalLinkEndReason =
  | 'client-closed'
  | 'revoked'
  | 'expired'
  | 'closing'
  | 'rejected'
  | 'pair-timeout'
  | 'busy'
  | 'already-paired'
  | 'protocol'
  | 'link-lost';

/**
 * Default lane rule: the bridge protocol's long poll, a plain-object body whose own `kind` is
 * `'wait'` and whose `timeoutMs` is not 0, parks in the `wait` lane; every other body, including a
 * zero-timeout wait that answers at once, is `control`. Clients that gate their own requests use
 * the same rule.
 */
export function defaultLocalLinkLane(_peerId: string, body: unknown): LocalLinkLane {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return 'control';
  const fields = body as Record<string, unknown>;
  return Object.hasOwn(fields, 'kind') && fields.kind === 'wait' && !(Object.hasOwn(fields, 'timeoutMs') && fields.timeoutMs === 0)
    ? 'wait'
    : 'control';
}

/**
 * Priority of a `control`-lane request within client-side scheduling (Lanes):
 * - `urgent`: cancellation (`kind: 'cancel'`), always prioritized and allowed to use reserved control slots;
 * - `slow`: potentially blocking control work (`kind: 'submit'`, which may load/unarchive a worker session),
 *   capped below full control capacity when capacity > 1 so at least one slot stays reachable for urgent control;
 * - `normal`: lightweight queries and checks (`status`, `health`, `events`, `list`, `route`, zero-timeout `wait`),
 *   which may borrow reserved control slots ahead of queued slow requests.
 */
export type LocalLinkControlPriority = 'urgent' | 'normal' | 'slow';

export function defaultLocalLinkControlPriority(body: unknown): LocalLinkControlPriority {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return 'normal';
  const fields = body as Record<string, unknown>;
  if (!Object.hasOwn(fields, 'kind')) return 'normal';
  if (fields.kind === 'cancel') return 'urgent';
  if (fields.kind === 'submit') return 'slow';
  return 'normal';
}

export type LocalLinkErrorCode =
  | 'E_LINK_OPTIONS' // bad arguments
  | 'E_LINK_NAME' // name is not lowercase letters, digits and single hyphens
  | 'E_LINK_IN_USE' // another listener owns the name
  | 'E_LINK_UNAVAILABLE' // nobody listens / cannot reach the link
  | 'E_LINK_TIMEOUT' // pairing or a request ran out of time (client side)
  | 'E_LINK_CANCELLED' // the client aborted pairing
  | 'E_LINK_REJECTED' // the owner said no, or did not answer in time
  | 'E_LINK_REVOKED' // the listener disconnected this peer
  | 'E_LINK_CLOSED' // the link is closed
  | 'E_LINK_PROTOCOL' // handshake/authentication failure or protocol violation
  | 'E_LINK_FRAME' // a message is too large or not JSON-serializable
  | 'E_LINK_BUSY' // too many peers or concurrent requests
  | 'E_LINK_REMOTE'; // handle() threw; see message and remoteCode

export class LocalLinkError extends Error {
  readonly code: LocalLinkErrorCode;
  /** For E_LINK_REMOTE: the `code` string of the error thrown by handle(), if any. */
  readonly remoteCode: string | undefined;
  /**
   * Finer cause, when known. The listener's goodbye reason for E_LINK_REVOKED (`revoked`,
   * `expired`), E_LINK_CLOSED (`closing`, ...), E_LINK_REJECTED (`rejected`, `pair-timeout`) and a
   * pairing E_LINK_BUSY (`busy`); `closed-locally` / `link-lost` for E_LINK_CLOSED without one;
   * `wait-lane-full` / `control-lane-full` for a request refused by a full lane; `pair-timeout`
   * for the client's own pairing deadline.
   */
  readonly reason: string | undefined;

  constructor(
    code: LocalLinkErrorCode,
    message: string,
    extra?: { cause?: unknown; remoteCode?: string | undefined; reason?: string | undefined },
  ) {
    super(message, extra && 'cause' in extra ? { cause: extra.cause } : undefined);
    this.name = 'LocalLinkError';
    this.code = code;
    this.remoteCode = extra?.remoteCode;
    this.reason = extra?.reason;
  }
}

export interface ListenLocalOptions {
  name: string;
  onPair: (peer: { id: string; code: string }) => Promise<boolean | 'busy' | 'already-paired'>;
  handle: (peerId: string, body: unknown, signal?: AbortSignal) => Promise<unknown>;
  /** Runs once per announced peer (onPair was called) after its socket closed. */
  onDisconnect?: (id: string, reason: LocalLinkEndReason) => void;
  /**
   * Lane of one request. Default defaultLocalLinkLane. Only an exact `'wait'` parks a request in
   * the wait lane; any other answer is `control`. A classifier that throws counts as `wait`, so a
   * request it cannot classify can never take a control slot.
   */
  lane?: (peerId: string, body: unknown) => LocalLinkLane;
  /**
   * Optional 32-byte secret shared with one remembered client. Set, every handshake on this
   * listener mixes it into the session keys under a separate protocol domain, so a client must
   * hold the same key: one without it, or with another, fails E{ready} and is dropped before
   * onPair. It does not approve anything: onPair still decides. Left out: the default handshake.
   */
  deviceKey?: Uint8Array;
}

export interface LocalListener {
  close(): Promise<void>;
  /** End one peer at once: E{bye, reason} reaches the client as E_LINK_REVOKED. Default `revoked`. */
  disconnect(id: string, reason?: 'revoked' | 'expired'): void;
}

export interface ConnectLocalOptions {
  name: string;
  onCode: (code: string) => void;
  /** Pairing deadline (connect + owner approval) and per-request deadline. Default 120 s. */
  timeoutMs?: number;
  /** Optional: abort a pairing that is still waiting for the owner. */
  signal?: AbortSignal;
  /**
   * Optional 32-byte secret shared with one listener (see ListenLocalOptions.deviceKey). A
   * listener with another key, or none, fails the handshake before any owner prompt:
   * E_LINK_PROTOCOL with reason `device-key`. Left out: the default handshake.
   */
  deviceKey?: Uint8Array;
}

export interface LocalConnection {
  request(body: unknown, deadlineMs?: number): Promise<unknown>;
  /** Ends the link locally; an open link first says goodbye, so the listener sees an orderly close. */
  close(): void;
  /** Slots per lane the listener announced; undefined for a listener without lanes (one shared pool of 16). */
  readonly lanes: LocalLinkLanes | undefined;
  /** Settles once, with the error that ended the link (E_LINK_CLOSED with reason `closed-locally` after close()). Never rejects. */
  readonly closed: Promise<LocalLinkError>;
}

// ---------------------------------------------------------------------------------------------
// Protocol constants and helpers

const PROTOCOL = 'hb-local-link/1';
const PROTOCOL_VERSION = 1;
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_MAX = 64;
const HANDSHAKE_FRAME_MAX = 1024;
const KEY_BYTES = 32;
const NONCE_BYTES = 32;
const TAG_BYTES = 16;
const CODE_DIGITS = 6;
const HELLO_TIMEOUT_MS = 2_000;
const UNAUTH_GRACE_MS = 250;
const BYE_GRACE_MS = 100;
const MAX_WAITING = 32;
const MAX_LINGERING = 64;
const MAX_TIMER_MS = 2_147_483_647;
const UNIX_PATH_MAX = 103;

type Message = { t: string } & Record<string, unknown>;

function optionsError(message: string): LocalLinkError {
  return new LocalLinkError('E_LINK_OPTIONS', message);
}

function protocolError(message: string, cause?: unknown): LocalLinkError {
  return new LocalLinkError('E_LINK_PROTOCOL', message, cause === undefined ? undefined : { cause });
}

/** A private copy of an optional device key; anything but 32 non-zero bytes is refused. */
function checkDeviceKey(key: unknown): Buffer | undefined {
  if (key === undefined) return undefined;
  if (!(key instanceof Uint8Array) || key.length !== KEY_BYTES || key.every((byte) => byte === 0)) {
    throw optionsError(`deviceKey must be ${KEY_BYTES} random bytes`);
  }
  return Buffer.from(key);
}

function checkName(name: unknown): string {
  const alias = name === undefined ? DEFAULT_LINK_NAME : name;
  if (typeof alias !== 'string' || alias.length === 0 || alias.length > NAME_MAX || !NAME_PATTERN.test(alias)) {
    throw new LocalLinkError(
      'E_LINK_NAME',
      `link name must be 1-${NAME_MAX} characters of a-z, 0-9 and single inner hyphens (default "${DEFAULT_LINK_NAME}")`,
    );
  }
  return alias;
}

function userTag(): string {
  let who = 'user';
  try {
    who = userInfo().username || who;
  } catch {
    if (typeof process.getuid === 'function') who = String(process.getuid());
  }
  return createHash('sha256').update(`${PROTOCOL}|user|${who.toLowerCase()}`).digest('hex').slice(0, 12);
}

interface UnixLinkTarget {
  readonly path: string;
  /** Existing directory (e.g. XDG_RUNTIME_DIR) that must already be a real directory owned by the user and not group/world-writable. */
  readonly verifyExistingDir?: string;
  /** Private directories owned by harness-bridge (parent -> child) to create/verify as real 0700 user directories. */
  readonly privateDirs: readonly string[];
  /** Whether the first directory in privateDirs may create missing ancestor directories (home-based paths only). */
  readonly allowRecursiveFirst: boolean;
}

function shortAlias(alias: string): string {
  return `h-${createHash('sha256').update(`${PROTOCOL}|alias|${alias}`).digest('hex').slice(0, 16)}`;
}

function stripTrailingSlash(dir: string): string {
  const trimmed = dir.replace(/\/+$/, '');
  return trimmed.length > 0 ? trimmed : '/';
}

function validXdgRuntimeDir(): string | undefined {
  const raw = process.env.XDG_RUNTIME_DIR;
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0') || !isAbsolute(raw)) return undefined;
  const clean = stripTrailingSlash(normalize(raw));
  return clean === '/' ? undefined : clean;
}

/**
 * Pure deterministic Unix socket path selection (identical on listener and client without probing
 * disk). Keeps ~/.harness-bridge/link-v1/<alias>.sock whenever it fits within UNIX_PATH_MAX (103
 * UTF-8 bytes), and otherwise falls back deterministically so long or multibyte UTF-8 home paths
 * never hit sun_path limits.
 */
function resolveUnixTarget(alias: string): UnixLinkTarget {
  const home = homedir();
  const defaultBase = join(home, '.harness-bridge');
  const defaultDir = join(defaultBase, 'link-v1');
  const defaultPath = join(defaultDir, `${alias}.sock`);
  if (Buffer.byteLength(defaultPath) <= UNIX_PATH_MAX) {
    return { path: defaultPath, privateDirs: [defaultBase, defaultDir], allowRecursiveFirst: true };
  }

  const short = shortAlias(alias);

  const shortHomeDir = join(home, '.hb');
  for (const file of [`${alias}.sock`, `${short}.sock`]) {
    const candidate = join(shortHomeDir, file);
    if (Buffer.byteLength(candidate) <= UNIX_PATH_MAX) {
      return { path: candidate, privateDirs: [shortHomeDir], allowRecursiveFirst: true };
    }
  }

  const xdg = validXdgRuntimeDir();
  if (xdg !== undefined) {
    const xdgDir = join(xdg, 'hb');
    for (const file of [`${alias}.sock`, `${short}.sock`]) {
      const candidate = join(xdgDir, file);
      if (Buffer.byteLength(candidate) <= UNIX_PATH_MAX) {
        return { path: candidate, verifyExistingDir: xdg, privateDirs: [xdgDir], allowRecursiveFirst: false };
      }
    }
  }

  const tagDirName = `hb-${userTag()}`;
  const tmpRoot = stripTrailingSlash(normalize(tmpdir()));
  const tmpRoots = tmpRoot === '/tmp' ? ['/tmp'] : [tmpRoot, '/tmp'];
  for (const root of tmpRoots) {
    const tmpDir = join(root, tagDirName);
    const candidate = join(tmpDir, `${short}.sock`);
    if (Buffer.byteLength(candidate) <= UNIX_PATH_MAX) {
      return { path: candidate, privateDirs: [tmpDir], allowRecursiveFirst: false };
    }
  }

  throw new LocalLinkError('E_LINK_NAME', 'socket path is too long for a unix socket');
}

/** The concrete pipe / socket path behind a logical link name. */
export function resolveLocalLinkPath(name: string): string {
  const alias = checkName(name);
  if (process.platform === 'win32') return `\\\\.\\pipe\\harness-bridge-link-v1-${userTag()}-${alias}`;
  return resolveUnixTarget(alias).path;
}

function resolveLimits(over: Partial<LocalLinkLimits> | undefined, hasDeviceKey = false): LocalLinkLimits {
  const pick = (key: keyof LocalLinkLimits, min: number, max: number): number => {
    const value = over?.[key];
    return typeof value === 'number' && Number.isFinite(value)
      ? Math.min(max, Math.max(min, Math.floor(value)))
      : LOCAL_LINK_LIMITS[key];
  };
  const maxPeers = pick('maxPeers', 1, 64);
  const hasExplicitMaxPending = typeof over?.maxPending === 'number' && Number.isFinite(over.maxPending);
  const defaultMaxPending =
    hasDeviceKey && maxPeers > LOCAL_LINK_LIMITS.maxPending
      ? Math.min(maxPeers, 32)
      : LOCAL_LINK_LIMITS.maxPending;
  return {
    handshakeTimeoutMs: pick('handshakeTimeoutMs', 50, 60_000),
    pairTimeoutMs: pick('pairTimeoutMs', 50, 600_000),
    maxFrameBytes: pick('maxFrameBytes', HANDSHAKE_FRAME_MAX, LOCAL_LINK_LIMITS.maxFrameBytes),
    maxPending: hasExplicitMaxPending ? pick('maxPending', 1, 64) : defaultMaxPending,
    maxPeers,
    maxInFlight: pick('maxInFlight', 1, 256),
    maxWaits: pick('maxWaits', 1, 64),
  };
}

/** Lanes from an E{accept}; anything malformed counts as a listener without lanes. */
function parseLanes(raw: unknown): LocalLinkLanes | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const fields = raw as Record<string, unknown>;
  const control = Object.hasOwn(fields, 'control') ? fields.control : undefined;
  const wait = Object.hasOwn(fields, 'wait') ? fields.wait : undefined;
  const slots = (value: unknown, max: number): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max;
  return slots(control, 256) && slots(wait, 64) ? Object.freeze({ control, wait }) : undefined;
}

function encodeFrame(payload: Buffer): Buffer {
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(payload.length, 0);
  return Buffer.concat([head, payload]);
}

function jsonBytes(message: object): Buffer {
  return Buffer.from(JSON.stringify(message), 'utf8');
}

/** Length-prefixed frame splitter; linear in the bytes received, bounded by the frame cap. */
class FrameReader {
  #chunks: Buffer[] = [];
  #bytes = 0;

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.#chunks.push(chunk);
    this.#bytes += chunk.length;
  }

  /** Next complete payload, or null when more bytes are needed. Throws on an empty/oversized frame. */
  next(maxBytes: number): Buffer | null {
    if (this.#bytes < 4) return null;
    let head = this.#chunks[0] as Buffer;
    if (head.length < 4) {
      head = Buffer.concat(this.#chunks);
      this.#chunks = [head];
    }
    const length = head.readUInt32BE(0);
    if (length === 0) throw new LocalLinkError('E_LINK_FRAME', 'empty frame');
    if (length > maxBytes) throw new LocalLinkError('E_LINK_FRAME', `frame of ${length} bytes exceeds the ${maxBytes}-byte limit`);
    const total = 4 + length;
    if (this.#bytes < total) return null;
    const all = this.#chunks.length === 1 ? head : Buffer.concat(this.#chunks);
    const rest = all.subarray(total);
    this.#chunks = rest.length > 0 ? [rest] : [];
    this.#bytes -= total;
    return all.subarray(4, total);
  }
}

function counterIv(seq: bigint): Buffer {
  const iv = Buffer.alloc(12);
  iv.writeBigUInt64BE(seq, 4);
  return iv;
}

/** Ordered authenticated encryption: one key per direction, implicit counter nonces. */
class SecureChannel {
  readonly #sendKey: Buffer;
  readonly #recvKey: Buffer;
  #sendSeq = 0n;
  #recvSeq = 0n;

  constructor(sendKey: Buffer, recvKey: Buffer) {
    this.#sendKey = sendKey;
    this.#recvKey = recvKey;
  }

  seal(plain: Buffer): Buffer {
    const cipher = createCipheriv('aes-256-gcm', this.#sendKey, counterIv(this.#sendSeq), { authTagLength: TAG_BYTES });
    this.#sendSeq += 1n;
    return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  }

  open(sealed: Buffer): Buffer {
    if (sealed.length < TAG_BYTES) throw protocolError('truncated encrypted frame');
    const decipher = createDecipheriv('aes-256-gcm', this.#recvKey, counterIv(this.#recvSeq), { authTagLength: TAG_BYTES });
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    let plain: Buffer;
    try {
      plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)), decipher.final()]);
    } catch (cause) {
      throw protocolError('encrypted frame failed authentication (tampered, replayed or out of order)', cause);
    }
    this.#recvSeq += 1n;
    return plain;
  }
}

interface Ephemeral {
  readonly privateKey: KeyObject;
  readonly pub: Buffer;
  readonly nonce: Buffer;
}

function newEphemeral(): Ephemeral {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const x = publicKey.export({ format: 'jwk' }).x;
  const pub = typeof x === 'string' ? Buffer.from(x, 'base64url') : Buffer.alloc(0);
  if (pub.length !== KEY_BYTES) throw protocolError('could not create an ephemeral key');
  return { privateKey, pub, nonce: randomBytes(NONCE_BYTES) };
}

function commitTo(pub: Buffer, nonce: Buffer): Buffer {
  return createHash('sha256').update(`${PROTOCOL}|commit|`).update(pub).update(nonce).digest();
}

interface Transcript {
  alias: string;
  commit: Buffer;
  clientPub: Buffer;
  clientNonce: Buffer;
  serverPub: Buffer;
  serverNonce: Buffer;
}

/**
 * Session keys and code. Without a device key: HKDF(X25519 shared, transcript) in the
 * `hb-local-link/1` domain, unchanged. With one: HKDF(shared ‖ deviceKey, transcript) in the
 * separate `hb-local-link/1+device` domain, so the two never yield the same keys.
 */
function deriveSession(
  own: Ephemeral,
  peerPub: Buffer,
  t: Transcript,
  role: 'client' | 'server',
  deviceKey?: Buffer,
): { channel: SecureChannel; code: string } {
  let shared: Buffer;
  try {
    const peerKey = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: peerPub.toString('base64url') }, format: 'jwk' });
    shared = diffieHellman({ privateKey: own.privateKey, publicKey: peerKey });
  } catch (cause) {
    throw protocolError('key agreement failed', cause);
  }
  if (shared.length !== KEY_BYTES || shared.every((byte) => byte === 0)) throw protocolError('degenerate key agreement');
  const domain = deviceKey === undefined ? PROTOCOL : `${PROTOCOL}+device`;
  const transcript = createHash('sha256')
    .update(`${domain}|transcript|${t.alias}|`)
    .update(t.commit)
    .update(t.clientPub)
    .update(t.clientNonce)
    .update(t.serverPub)
    .update(t.serverNonce)
    .digest();
  const ikm = deviceKey === undefined ? shared : Buffer.concat([shared, deviceKey]);
  const keys = Buffer.from(hkdfSync('sha256', ikm, transcript, `${domain}|keys`, 2 * KEY_BYTES));
  const sas = Buffer.from(hkdfSync('sha256', ikm, transcript, `${domain}|code`, 8));
  ikm.fill(0);
  const code = (sas.readBigUInt64BE(0) % 1_000_000n).toString().padStart(CODE_DIGITS, '0');
  const c2s = keys.subarray(0, KEY_BYTES);
  const s2c = keys.subarray(KEY_BYTES);
  return { channel: role === 'client' ? new SecureChannel(c2s, s2c) : new SecureChannel(s2c, c2s), code };
}

function parseMessage(bytes: Buffer): Message {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch (cause) {
    throw protocolError('malformed message', cause);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value) || typeof (value as { t?: unknown }).t !== 'string') {
    throw protocolError('malformed message');
  }
  return value as Message;
}

function b64Field(message: Message, key: string, bytes: number): Buffer {
  const text = message[key];
  if (typeof text !== 'string' || text.length > 64) throw protocolError(`invalid ${key}`);
  const value = Buffer.from(text, 'base64url');
  if (value.length !== bytes || value.toString('base64url') !== text) throw protocolError(`invalid ${key}`);
  return value;
}

function errnoCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

// ---------------------------------------------------------------------------------------------
// Unix socket housekeeping (Windows named pipes need none)

function unavailableErrno(message: string, err: unknown): LocalLinkError {
  const code = errnoCode(err);
  return new LocalLinkError('E_LINK_UNAVAILABLE', message, code ? { cause: { code } } : undefined);
}

async function ensurePrivateDir(folder: string, allowRecursive: boolean): Promise<void> {
  const verify = async (info: Stats): Promise<void> => {
    const uid = typeof process.getuid === 'function' ? process.getuid() : info.uid;
    if (!info.isDirectory() || info.uid !== uid) {
      throw new LocalLinkError('E_LINK_UNAVAILABLE', 'local link directory is not a private directory of the current user');
    }
    if ((info.mode & 0o077) !== 0) {
      try {
        await chmod(folder, 0o700);
      } catch (err) {
        throw unavailableErrno('could not tighten local link directory permissions', err);
      }
    }
  };

  const existing = await lstat(folder).catch((err: unknown) => {
    if (errnoCode(err) === 'ENOENT') return undefined;
    throw unavailableErrno('local link directory is not accessible', err);
  });
  if (existing !== undefined) {
    await verify(existing);
    return;
  }
  try {
    await mkdir(folder, { recursive: allowRecursive, mode: 0o700 });
  } catch (err) {
    if (errnoCode(err) !== 'EEXIST') {
      throw unavailableErrno('could not prepare local link directory', err);
    }
  }
  let created: Stats;
  try {
    created = await lstat(folder);
  } catch (err) {
    throw unavailableErrno('local link directory is not accessible', err);
  }
  await verify(created);
}

async function prepareUnixPath(target: UnixLinkTarget): Promise<void> {
  if (target.verifyExistingDir !== undefined) {
    const parent = await lstat(target.verifyExistingDir).catch(() => undefined);
    const uid = typeof process.getuid === 'function' ? process.getuid() : parent?.uid;
    if (parent === undefined || !parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022) !== 0) {
      throw new LocalLinkError('E_LINK_UNAVAILABLE', 'local link runtime directory is not a private directory of the current user');
    }
  }
  for (const [index, folder] of target.privateDirs.entries()) {
    await ensurePrivateDir(folder, index === 0 && target.allowRecursiveFirst);
  }
  const existing = await lstat(target.path).catch((err: unknown) => {
    if (errnoCode(err) === 'ENOENT') return undefined;
    throw unavailableErrno('could not inspect local link path', err);
  });
  if (existing === undefined) return;
  if (!existing.isSocket()) throw new LocalLinkError('E_LINK_IN_USE', 'local link path exists and is not a socket');
  if (await socketIsLive(target.path)) throw new LocalLinkError('E_LINK_IN_USE', 'another process already listens on this link');
  await unlink(target.path).catch(() => undefined); // stale socket left by a crashed listener
}

function socketIsLive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createConnection({ path });
    const finish = (live: boolean): void => {
      probe.destroy();
      resolve(live);
    };
    probe.once('connect', () => finish(true));
    probe.once('error', (err) => finish(errnoCode(err) !== 'ECONNREFUSED' && errnoCode(err) !== 'ENOENT'));
    probe.setTimeout(1000, () => finish(true));
  });
}

// ---------------------------------------------------------------------------------------------
// Listener (DSH side)

type PeerState = 'handshake' | 'confirming' | 'awaiting' | 'paired' | 'closed';
/** `bye`: tell an authenticated client why first. `linger`: a clear-text goodbye was already written. `dismiss`: send clear-text busy and drop. */
type Ending = 'destroy' | 'bye' | 'linger' | 'dismiss';

interface PeerHandle {
  state(): PeerState;
  readonly attachedAt: number;
  terminate(reason: LocalLinkEndReason, ending?: Ending): void;
  /** Settles after the socket closed and onDisconnect ran. */
  closed: Promise<void>;
}

interface WireError {
  kind: 'remote' | 'busy' | 'frame';
  message: string;
  code?: string;
  /** For `busy`: the lane that was full. */
  lane?: LocalLinkLane;
}

/** Clear-text goodbye after an E{ready} that did not authenticate (different keys, or tampering). */
const HANDSHAKE_REFUSED = 'handshake';

function toWireError(err: unknown): WireError {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : 'request failed';
  const code = errnoCode(err);
  return {
    kind: 'remote',
    message: message.slice(0, 1000),
    ...(code !== undefined && /^[A-Za-z0-9_.:-]{1,64}$/.test(code) ? { code } : {}),
  };
}

export async function listenLocal(options: ListenLocalOptions, limits?: Partial<LocalLinkLimits>): Promise<LocalListener> {
  if (options === null || typeof options !== 'object') throw optionsError('options are required');
  const { onPair, handle, onDisconnect } = options;
  if (typeof onPair !== 'function') throw optionsError('onPair is required: pairing is never approved by default');
  if (typeof handle !== 'function') throw optionsError('handle is required');
  if (onDisconnect !== undefined && typeof onDisconnect !== 'function') throw optionsError('onDisconnect must be a function');
  const classify = options.lane ?? defaultLocalLinkLane;
  if (typeof classify !== 'function') throw optionsError('lane must be a function');
  const deviceKey = checkDeviceKey(options.deviceKey);
  const alias = checkName(options.name);
  const unixTarget = process.platform !== 'win32' ? resolveUnixTarget(alias) : undefined;
  const path = unixTarget !== undefined ? unixTarget.path : resolveLocalLinkPath(alias);
  const lim = resolveLimits(limits, deviceKey !== undefined);
  if (unixTarget !== undefined) await prepareUnixPath(unixTarget);

  const peers = new Map<string, PeerHandle>();
  const waiting: Array<{ socket: Socket; cleanup: () => void }> = [];
  const lingering = new Set<Socket>();
  const unauthGraceMs = Math.min(UNAUTH_GRACE_MS, lim.handshakeTimeoutMs);
  const maxWaiting = Math.min(MAX_WAITING, lim.maxPending * 8);
  let drainTimer: NodeJS.Timeout | undefined;
  let draining = false;
  let closing = false;
  let closed: Promise<void> | undefined;

  // Dismiss an unauthenticated socket with a clear-text busy goodbye and a brief linger
  // before destroying it, so a silent reconnect loop cannot churn the pending slots.
  const dismiss = (socket: Socket, reason: 'busy'): void => {
    socket.pause();
    socket.removeAllListeners('data');
    if (closing || socket.destroyed) {
      socket.destroy();
      return;
    }
    try {
      socket.write(encodeFrame(jsonBytes({ t: 'bye', v: PROTOCOL_VERSION, reason })));
    } catch {
      // the socket is going away anyway
    }
    if (lingering.size >= MAX_LINGERING) {
      const oldest = lingering.values().next().value;
      if (oldest !== undefined) {
        lingering.delete(oldest);
        oldest.destroy();
      }
    }
    lingering.add(socket);
    const drop = setTimeout(() => {
      lingering.delete(socket);
      socket.destroy();
    }, BYE_GRACE_MS);
    drop.unref();
    socket.once('close', () => {
      clearTimeout(drop);
      lingering.delete(socket);
    });
  };

  const count = (): { pending: number; paired: number } => {
    let pending = 0;
    let paired = 0;
    for (const peer of peers.values()) {
      const state = peer.state();
      if (state === 'paired') paired += 1;
      else if (state !== 'closed') pending += 1;
    }
    return { pending, paired };
  };

  const laneOf = (peerId: string, body: unknown): LocalLinkLane => {
    try {
      return classify(peerId, body) === 'wait' ? 'wait' : 'control';
    } catch {
      return 'wait'; // unclassifiable: never at the expense of a control slot
    }
  };

  const isUnauthenticated = (state: PeerState): boolean => state === 'handshake' || state === 'confirming';

  const unauthenticatedPeers = (): { oldest?: PeerHandle; oldestEvictable?: PeerHandle } => {
    const now = performance.now();
    let oldest: PeerHandle | undefined;
    let oldestEvictable: PeerHandle | undefined;
    for (const peer of peers.values()) {
      if (!isUnauthenticated(peer.state())) continue;
      if (oldest === undefined) oldest = peer;
      if (oldestEvictable === undefined && now - peer.attachedAt >= unauthGraceMs) {
        oldestEvictable = peer;
      }
    }
    return { oldest, oldestEvictable };
  };

  const clearDrainTimer = (): void => {
    if (drainTimer !== undefined) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
  };

  const scheduleDrain = (delayMs: number): void => {
    clearDrainTimer();
    if (closing || waiting.length === 0) return;
    drainTimer = setTimeout(() => {
      drainTimer = undefined;
      drainWaiting();
    }, Math.max(1, Math.ceil(delayMs)));
    drainTimer.unref();
  };

  const drainWaiting = (): void => {
    if (draining) return;
    draining = true;
    try {
      clearDrainTimer();
      while (waiting.length > 0) {
        if (closing) {
          for (const entry of waiting.splice(0)) {
            entry.cleanup();
            entry.socket.destroy();
          }
          return;
        }
        const head = waiting[0]!;
        if (head.socket.destroyed) {
          waiting.shift();
          head.cleanup();
          continue;
        }
        if (count().pending >= lim.maxPending) {
          const { oldest, oldestEvictable } = unauthenticatedPeers();
          if (oldest === undefined) {
            // Every pending slot is awaiting owner approval: never evict them; refuse waiting callers at once.
            for (const entry of waiting.splice(0)) {
              entry.cleanup();
              dismiss(entry.socket, 'busy');
            }
            return;
          }
          if (oldestEvictable === undefined) {
            scheduleDrain(unauthGraceMs - (performance.now() - oldest.attachedAt));
            return;
          }
          oldestEvictable.terminate('busy', 'dismiss');
        }
        const next = waiting.shift()!;
        next.cleanup();
        if (next.socket.destroyed) continue;
        admit(next.socket);
        if (!next.socket.destroyed) next.socket.resume();
      }
    } finally {
      draining = false;
    }
  };

  const admit = (socket: Socket): void => {
    const id = randomUUID();
    const attachedAt = performance.now();
    const own = newEphemeral();
    const commit = commitTo(own.pub, own.nonce);
    const reader = new FrameReader();
    const peerAbort = new AbortController();
    let state: PeerState = 'handshake';
    let channel: SecureChannel | undefined;
    let code = '';
    let announced = false;
    let ended: LocalLinkEndReason = 'link-lost';
    // Requests per lane: a parked wait never holds a control slot.
    let inFlight = 0;
    let parked = 0;
    let pairTimer: NodeJS.Timeout | undefined;
    const isClosed = (): boolean => state === 'closed';

    const terminate = (reason: LocalLinkEndReason, ending: Ending = 'destroy'): void => {
      if (state === 'closed') return;
      const wasPending = state !== 'paired';
      state = 'closed';
      ended = reason;
      clearTimeout(helloTimer);
      clearTimeout(handshakeTimer);
      if (pairTimer !== undefined) clearTimeout(pairTimer);
      if (ending === 'dismiss') {
        peers.delete(id);
        dismiss(socket, 'busy');
        peerAbort.abort();
        return;
      }
      let linger = ending === 'linger';
      if (ending === 'bye' && channel !== undefined && !socket.destroyed) {
        try {
          socket.end(encodeFrame(channel.seal(jsonBytes({ t: 'bye', reason }))));
          linger = true;
        } catch {
          // the socket is going away anyway
        }
      }
      if (linger && !socket.destroyed) {
        const drop = setTimeout(() => socket.destroy(), BYE_GRACE_MS);
        drop.unref();
        socket.once('close', () => clearTimeout(drop));
      } else socket.destroy();
      peerAbort.abort();
      if (wasPending && !closing && waiting.length > 0) queueMicrotask(drainWaiting);
    };

    const helloTimer = setTimeout(() => terminate('protocol'), Math.min(HELLO_TIMEOUT_MS, lim.handshakeTimeoutMs));
    helloTimer.unref();
    const handshakeTimer = setTimeout(() => terminate('protocol'), lim.handshakeTimeoutMs);
    handshakeTimer.unref();
    let markClosed: () => void = () => undefined;
    const closedPromise = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    peers.set(id, { state: () => state, attachedAt, terminate, closed: closedPromise });

    const writeSealed = (message: Buffer): void => {
      if (channel === undefined || socket.destroyed) return;
      const flushed = socket.write(encodeFrame(channel.seal(message)));
      if (!flushed && !socket.isPaused()) {
        // back-pressure: read no further requests until the peer drains our replies
        socket.pause();
        socket.once('drain', () => {
          if (!isClosed()) socket.resume();
        });
      }
    };

    const respond = (rid: number, reply: { ok: true; body: unknown } | { ok: false; error: WireError }): void => {
      if (state !== 'paired') return; // revoked or closed: late results are dropped
      let bytes: Buffer;
      try {
        bytes = jsonBytes({ t: 'res', id: rid, ...reply });
      } catch {
        bytes = jsonBytes({ t: 'res', id: rid, ok: false, error: { kind: 'remote', message: 'result is not JSON-serializable' } });
      }
      if (bytes.length + TAG_BYTES > lim.maxFrameBytes) {
        bytes = jsonBytes({ t: 'res', id: rid, ok: false, error: { kind: 'frame', message: 'result exceeds the frame limit' } });
      }
      writeSealed(bytes);
    };

    const decide = (approved: boolean, reason: 'rejected' | 'pair-timeout' | 'busy' | 'already-paired'): void => {
      if (state !== 'awaiting') return;
      if (pairTimer !== undefined) clearTimeout(pairTimer);
      if (!approved) return terminate(reason, 'bye');
      if (count().paired >= lim.maxPeers) return terminate('busy', 'bye');
      state = 'paired';
      // Older clients ignore `lanes`; newer ones size their own queues by it.
      writeSealed(jsonBytes({ t: 'accept', lanes: { control: lim.maxInFlight, wait: lim.maxWaits } }));
      if (waiting.length > 0) drainWaiting();
    };

    const askOwner = (): void => {
      pairTimer = setTimeout(() => decide(false, 'pair-timeout'), lim.pairTimeoutMs);
      pairTimer.unref();
      announced = true;
      let verdict: Promise<unknown>;
      try {
        verdict = Promise.resolve(onPair(Object.freeze({ id, code })));
      } catch (err) {
        verdict = Promise.reject(err);
      }
      verdict.then(
        (answer) => decide(answer === true, answer === 'busy' || answer === 'already-paired' ? answer : 'rejected'), // only an explicit true approves
        () => decide(false, 'rejected'),
      );
    };

    const onRequest = (message: Message): void => {
      const rid = message.id;
      if (typeof rid !== 'number' || !Number.isSafeInteger(rid) || rid <= 0) throw protocolError('invalid request id');
      const lane = laneOf(id, message.body);
      if (lane === 'wait' ? parked >= lim.maxWaits : inFlight >= lim.maxInFlight) {
        respond(rid, {
          ok: false,
          error: { kind: 'busy', lane, message: lane === 'wait' ? 'too many parked waits' : 'too many concurrent requests' },
        });
        return;
      }
      if (lane === 'wait') parked += 1;
      else inFlight += 1;
      const release = (): void => {
        if (lane === 'wait') parked -= 1;
        else inFlight -= 1;
      };
      let result: Promise<unknown>;
      try {
        result = Promise.resolve(handle(id, message.body, peerAbort.signal));
      } catch (err) {
        result = Promise.reject(err);
      }
      result.then(
        (body) => {
          release();
          respond(rid, { ok: true, body });
        },
        (err: unknown) => {
          release();
          respond(rid, { ok: false, error: toWireError(err) });
        },
      );
    };

    const onFrame = (frame: Buffer): void => {
      switch (state) {
        case 'handshake': {
          const message = parseMessage(frame);
          if (message.t !== 'hello' || message.v !== PROTOCOL_VERSION) throw protocolError('expected hello');
          const clientPub = b64Field(message, 'pub', KEY_BYTES);
          const clientNonce = b64Field(message, 'n', NONCE_BYTES);
          const session = deriveSession(
            own,
            clientPub,
            { alias, commit, clientPub, clientNonce, serverPub: own.pub, serverNonce: own.nonce },
            'server',
            deviceKey,
          );
          channel = session.channel;
          code = session.code;
          clearTimeout(helloTimer);
          state = 'confirming';
          socket.write(encodeFrame(jsonBytes({ t: 'reveal', v: PROTOCOL_VERSION, pub: own.pub.toString('base64url'), n: own.nonce.toString('base64url') })));
          return;
        }
        case 'confirming': {
          if (channel === undefined) throw protocolError('no session');
          let ready: Message;
          try {
            ready = parseMessage(channel.open(frame));
          } catch {
            // Keys differ (another device key, or none) or the frame was damaged. This client
            // cannot open sealed frames: tell it in clear text and drop it; onPair never runs.
            if (!socket.destroyed) {
              socket.end(encodeFrame(jsonBytes({ t: 'bye', v: PROTOCOL_VERSION, reason: HANDSHAKE_REFUSED })));
            }
            terminate('protocol', 'linger');
            return;
          }
          if (ready.t !== 'ready') throw protocolError('expected ready');
          clearTimeout(handshakeTimer);
          state = 'awaiting';
          askOwner();
          if (waiting.length > 0) drainWaiting();
          return;
        }
        case 'paired': {
          if (channel === undefined) throw protocolError('no session');
          const message = parseMessage(channel.open(frame));
          if (message.t === 'req') return onRequest(message);
          if (message.t === 'bye') return terminate('client-closed');
          throw protocolError('unexpected message');
        }
        default:
          // 'awaiting': the client may say nothing until the owner decides
          throw protocolError(`unexpected frame while ${state}`);
      }
    };

    socket.on('data', (chunk: Buffer) => {
      if (isClosed()) return;
      reader.push(chunk);
      try {
        while (!isClosed()) {
          const frame = reader.next(state === 'paired' ? lim.maxFrameBytes : HANDSHAKE_FRAME_MAX);
          if (frame === null) break;
          onFrame(frame);
        }
      } catch {
        terminate('protocol'); // any violation, oversize or authentication failure drops the peer
      }
    });

    socket.on('close', () => {
      terminate('link-lost'); // no-op when the peer already ended for a known reason
      peers.delete(id);
      if (announced) {
        announced = false;
        try {
          onDisconnect?.(id, ended);
        } catch {
          // a throwing callback must not break the listener
        }
      }
      markClosed();
    });

    socket.write(encodeFrame(jsonBytes({ t: 'commit', v: PROTOCOL_VERSION, c: commit.toString('base64url') })));
  };

  const attach = (socket: Socket): void => {
    socket.on('error', () => undefined);
    if (closing) {
      socket.destroy();
      return;
    }
    if (waiting.length === 0 && count().pending < lim.maxPending) {
      admit(socket);
      return;
    }
    if (waiting.length === 0) {
      const { oldest, oldestEvictable } = unauthenticatedPeers();
      if (oldest === undefined) {
        dismiss(socket, 'busy');
        return;
      }
      if (oldestEvictable !== undefined) {
        oldestEvictable.terminate('busy', 'dismiss');
        admit(socket);
        return;
      }
    }
    if (count().pending >= lim.maxPending && unauthenticatedPeers().oldest === undefined) {
      dismiss(socket, 'busy');
      return;
    }
    if (waiting.length >= maxWaiting) {
      dismiss(socket, 'busy');
      return;
    }
    // Hold briefly without writing commit/busy until a pending slot opens or an unauthenticated
    // peer passes its grace window, so legitimate handshakes are never evicted mid-flight and a
    // flood that opens on every frame cannot churn pending slots.
    socket.pause();
    const remove = (): void => {
      const idx = waiting.indexOf(entry);
      if (idx >= 0) waiting.splice(idx, 1);
      if (waiting.length === 0) clearDrainTimer();
    };
    const cleanup = (): void => {
      socket.off('close', remove);
    };
    const entry = { socket, cleanup };
    socket.once('close', remove);
    waiting.push(entry);
    drainWaiting();
  };

  const server = createServer({ allowHalfOpen: false });
  server.maxConnections = lim.maxPending + lim.maxPeers + maxWaiting + MAX_LINGERING;
  server.on('connection', attach);
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening);
      const code = errnoCode(err);
      const cause = code ? { code } : undefined;
      reject(
        code === 'EADDRINUSE' || code === 'EACCES' || code === 'EPERM'
          ? new LocalLinkError('E_LINK_IN_USE', 'another process already listens on this link', cause ? { cause } : undefined)
          : new LocalLinkError('E_LINK_UNAVAILABLE', 'could not open the local link', cause ? { cause } : undefined),
      );
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(path);
  });
  server.on('error', () => undefined); // accept errors must not crash the host; sockets report their own
  if (process.platform !== 'win32') await chmod(path, 0o600).catch(() => undefined);

  return {
    close(): Promise<void> {
      if (closed === undefined) {
        closing = true;
        // node reports the server closed before each socket's own 'close' (and so before
        // onDisconnect); resolve only once both have happened.
        const serverClosed = new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
        const peersClosed = [...peers.values()].map((peer) => {
          peer.terminate('closing', 'bye');
          return peer.closed;
        });
        clearDrainTimer();
        for (const entry of waiting.splice(0)) {
          entry.cleanup();
          entry.socket.destroy();
        }
        for (const socket of lingering) socket.destroy();
        lingering.clear();
        closed = Promise.all([serverClosed, ...peersClosed]).then(() => undefined);
      }
      return closed;
    },
    disconnect(id: string, reason?: 'revoked' | 'expired'): void {
      peers.get(id)?.terminate(reason === 'expired' ? 'expired' : 'revoked', 'bye');
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Client (T3 side)

type ClientState = 'commit' | 'reveal' | 'awaiting' | 'open' | 'closed';

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: LocalLinkError) => void;
  timer: NodeJS.Timeout;
}

const BYE_REASON = /^[a-z][a-z-]{0,31}$/;

function byeError(reason: unknown, pairing: boolean): LocalLinkError {
  const why = typeof reason === 'string' && BYE_REASON.test(reason) ? reason : 'closed';
  if (pairing && why === 'rejected') return new LocalLinkError('E_LINK_REJECTED', 'the listener owner rejected the pairing', { reason: why });
  if (pairing && why === 'pair-timeout') return new LocalLinkError('E_LINK_REJECTED', 'the listener owner did not confirm in time', { reason: why });
  if (why === 'busy' || why === 'already-paired') return new LocalLinkError('E_LINK_BUSY', 'the listener has no free peer slot', { reason: why });
  if (why === 'revoked') return new LocalLinkError('E_LINK_REVOKED', 'the listener revoked this link', { reason: why });
  if (why === 'expired') return new LocalLinkError('E_LINK_REVOKED', 'the listener ended this link: its grant expired', { reason: why });
  return new LocalLinkError('E_LINK_CLOSED', `the listener closed the link (${why})`, { reason: why });
}

function fromWireError(raw: unknown): LocalLinkError {
  const error = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const message = typeof error.message === 'string' ? error.message : 'request failed';
  if (error.kind === 'busy') {
    const reason = error.lane === 'wait' ? 'wait-lane-full' : error.lane === 'control' ? 'control-lane-full' : undefined;
    return new LocalLinkError('E_LINK_BUSY', message, { reason });
  }
  if (error.kind === 'frame') return new LocalLinkError('E_LINK_FRAME', message);
  return new LocalLinkError('E_LINK_REMOTE', message, { remoteCode: typeof error.code === 'string' ? error.code : undefined });
}

export async function connectLocal(options: ConnectLocalOptions): Promise<LocalConnection> {
  if (options === null || typeof options !== 'object') throw optionsError('options are required');
  const { onCode, signal } = options;
  if (typeof onCode !== 'function') throw optionsError('onCode is required so the owner can compare the pairing code');
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS) {
    throw optionsError('timeoutMs must be a positive number of milliseconds');
  }
  const deviceKey = checkDeviceKey(options.deviceKey);
  const alias = checkName(options.name);
  const path = resolveLocalLinkPath(alias);
  if (signal?.aborted) throw new LocalLinkError('E_LINK_CANCELLED', 'pairing was cancelled');

  return new Promise<LocalConnection>((resolve, reject) => {
    const own = newEphemeral();
    const reader = new FrameReader();
    const pending = new Map<number, PendingRequest>();
    let state: ClientState = 'commit';
    let connected = false;
    let settled = false;
    let commit: Buffer | undefined;
    let channel: SecureChannel | undefined;
    let nextId = 1;
    let closeReason: LocalLinkError | undefined;
    let lanes: LocalLinkLanes | undefined;
    let endedWith: (err: LocalLinkError) => void = () => undefined;
    const ended = new Promise<LocalLinkError>((settle) => {
      endedWith = settle;
    });
    const isClosed = (): boolean => state === 'closed';

    const socket = createConnection({ path, allowHalfOpen: false });

    const fail = (err: LocalLinkError, linger = false): void => {
      if (state === 'closed') return;
      state = 'closed';
      closeReason = err;
      clearTimeout(pairTimer);
      signal?.removeEventListener('abort', onAbort);
      if (linger && !socket.destroyed) {
        const drop = setTimeout(() => socket.destroy(), BYE_GRACE_MS);
        drop.unref();
        socket.once('close', () => clearTimeout(drop));
      } else socket.destroy();
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
      if (!settled) {
        settled = true;
        reject(err);
      }
      endedWith(err);
    };

    const pairTimer = setTimeout(
      () => fail(new LocalLinkError('E_LINK_TIMEOUT', `pairing was not confirmed within ${timeoutMs} ms`, { reason: 'pair-timeout' })),
      timeoutMs,
    );
    pairTimer.unref();
    const onAbort = (): void => fail(new LocalLinkError('E_LINK_CANCELLED', 'pairing was cancelled'));
    signal?.addEventListener('abort', onAbort, { once: true });

    const writeSealed = (message: object): void => {
      if (channel === undefined || socket.destroyed) return;
      socket.write(encodeFrame(channel.seal(jsonBytes(message))));
    };

    const request = (body: unknown, deadlineMs = timeoutMs): Promise<unknown> => {
      if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > MAX_TIMER_MS) {
        return Promise.reject(optionsError('invalid request deadline'));
      }
      const session = channel;
      if (state !== 'open' || session === undefined) {
        return Promise.reject(closeReason ?? new LocalLinkError('E_LINK_CLOSED', 'the link is not open'));
      }
      const rid = nextId;
      let bytes: Buffer;
      try {
        bytes = jsonBytes({ t: 'req', id: rid, body });
      } catch (cause) {
        return Promise.reject(new LocalLinkError('E_LINK_FRAME', 'request body is not JSON-serializable', { cause }));
      }
      if (bytes.length + TAG_BYTES > LOCAL_LINK_LIMITS.maxFrameBytes) {
        return Promise.reject(new LocalLinkError('E_LINK_FRAME', `request exceeds the ${LOCAL_LINK_LIMITS.maxFrameBytes}-byte frame limit`));
      }
      nextId += 1;
      return new Promise<unknown>((resolveRequest, rejectRequest) => {
        const timer = setTimeout(() => {
          if (pending.delete(rid)) rejectRequest(new LocalLinkError('E_LINK_TIMEOUT', `no response within ${deadlineMs} ms`));
        }, deadlineMs);
        timer.unref();
        pending.set(rid, { resolve: resolveRequest, reject: rejectRequest, timer });
        socket.write(encodeFrame(session.seal(bytes)));
      });
    };

    const connection: LocalConnection = {
      request,
      close: () => {
        // An open link says goodbye first, so the listener can tell an orderly close from a lost link.
        let linger = false;
        if (state === 'open' && channel !== undefined && !socket.destroyed) {
          try {
            socket.end(encodeFrame(channel.seal(jsonBytes({ t: 'bye', reason: 'closed' }))));
            linger = true;
          } catch {
            // destroyed by fail() below
          }
        }
        fail(new LocalLinkError('E_LINK_CLOSED', 'the link was closed locally', { reason: 'closed-locally' }), linger);
      },
      get lanes(): LocalLinkLanes | undefined {
        return lanes;
      },
      closed: ended,
    };

    /** The listener could not open our E{ready}: the two sides hold different device keys (or none). */
    const refusedHandshake = (frame: Buffer): LocalLinkError | undefined => {
      let message: Message;
      try {
        message = parseMessage(frame);
      } catch {
        return undefined;
      }
      if (message.t === 'bye' && message.v === PROTOCOL_VERSION && message.reason === 'busy') {
        return byeError('busy', true);
      }
      if (message.t !== 'bye' || message.reason !== HANDSHAKE_REFUSED) return undefined;
      return new LocalLinkError(
        'E_LINK_PROTOCOL',
        deviceKey === undefined
          ? 'the listener refused the handshake: it requires a device key'
          : 'the listener refused the handshake: it does not hold this device key',
        { reason: 'device-key' },
      );
    };

    const onResponse = (message: Message): void => {
      const rid = message.id;
      if (typeof rid !== 'number' || !Number.isSafeInteger(rid) || rid <= 0 || rid >= nextId) {
        throw protocolError('response to a request that was never sent');
      }
      const entry = pending.get(rid);
      if (entry === undefined) return; // already timed out: drop the late reply
      pending.delete(rid);
      clearTimeout(entry.timer);
      if (message.ok === true) entry.resolve(message.body);
      else entry.reject(fromWireError(message.error));
    };

    const onFrame = (frame: Buffer): void => {
      switch (state) {
        case 'commit': {
          const message = parseMessage(frame);
          if (message.t === 'bye' && message.v === PROTOCOL_VERSION && message.reason === 'busy') {
            throw byeError('busy', true);
          }
          if (message.t !== 'commit' || message.v !== PROTOCOL_VERSION) throw protocolError(`listener does not speak ${PROTOCOL}`);
          commit = b64Field(message, 'c', 32);
          state = 'reveal';
          socket.write(encodeFrame(jsonBytes({ t: 'hello', v: PROTOCOL_VERSION, pub: own.pub.toString('base64url'), n: own.nonce.toString('base64url') })));
          return;
        }
        case 'reveal': {
          const message = parseMessage(frame);
          if (message.t === 'bye' && message.v === PROTOCOL_VERSION && message.reason === 'busy') {
            throw byeError('busy', true);
          }
          if (message.t !== 'reveal' || message.v !== PROTOCOL_VERSION || commit === undefined) throw protocolError('expected reveal');
          const serverPub = b64Field(message, 'pub', KEY_BYTES);
          const serverNonce = b64Field(message, 'n', NONCE_BYTES);
          if (!timingSafeEqual(commitTo(serverPub, serverNonce), commit)) {
            throw protocolError('listener key does not match its commitment');
          }
          const session = deriveSession(
            own,
            serverPub,
            { alias, commit, clientPub: own.pub, clientNonce: own.nonce, serverPub, serverNonce },
            'client',
            deviceKey,
          );
          channel = session.channel;
          state = 'awaiting';
          try {
            onCode(session.code);
          } catch (cause) {
            throw new LocalLinkError('E_LINK_CANCELLED', 'onCode failed, pairing aborted', { cause });
          }
          if (isClosed()) return; // onCode aborted the pairing
          writeSealed({ t: 'ready' });
          return;
        }
        case 'awaiting': {
          if (channel === undefined) throw protocolError('no session');
          let message: Message;
          try {
            message = parseMessage(channel.open(frame));
          } catch (err) {
            throw refusedHandshake(frame) ?? err;
          }
          if (message.t === 'bye') throw byeError(message.reason, true);
          if (message.t !== 'accept') throw protocolError('unexpected message during pairing');
          lanes = parseLanes(message.lanes);
          state = 'open';
          clearTimeout(pairTimer);
          signal?.removeEventListener('abort', onAbort);
          settled = true;
          resolve(connection);
          return;
        }
        case 'open': {
          if (channel === undefined) throw protocolError('no session');
          const message = parseMessage(channel.open(frame));
          if (message.t === 'res') return onResponse(message);
          if (message.t === 'bye') throw byeError(message.reason, false);
          throw protocolError('unexpected message');
        }
        default:
          return;
      }
    };

    socket.once('connect', () => {
      connected = true;
    });
    socket.on('data', (chunk: Buffer) => {
      if (isClosed()) return;
      reader.push(chunk);
      try {
        while (!isClosed()) {
          const frame = reader.next(state === 'open' ? LOCAL_LINK_LIMITS.maxFrameBytes : HANDSHAKE_FRAME_MAX);
          if (frame === null) break;
          onFrame(frame);
        }
      } catch (err) {
        fail(err instanceof LocalLinkError ? err : protocolError('link failure', err));
      }
    });
    socket.on('error', (err) => {
      const code = errnoCode(err);
      const cause = code ? { code } : undefined;
      if (connected) {
        fail(new LocalLinkError('E_LINK_CLOSED', 'the link failed', { ...(cause ? { cause } : {}), reason: 'link-lost' }));
        return;
      }
      fail(
        new LocalLinkError(
          'E_LINK_UNAVAILABLE',
          code === 'EACCES' || code === 'EPERM' ? 'the link belongs to another user' : 'no harness is listening on this link',
          cause ? { cause } : undefined,
        ),
      );
    });
    socket.on('close', () => fail(new LocalLinkError('E_LINK_CLOSED', 'the listener closed the link', { reason: 'link-lost' })));
  });
}
