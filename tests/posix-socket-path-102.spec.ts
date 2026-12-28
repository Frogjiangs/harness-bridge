// @vitest-environment node
/**
 * P1-5 · POSIX Unix domain socket sun_path (103-byte) fallback, determinism & directory security.
 * Verifies:
 * 1. Backward compatibility: short HOME keeps ~/.harness-bridge/link-v1/<alias>.sock unchanged.
 * 2. Long ASCII HOME & 8-CJK-char UTF-8 HOME with hb-device-<32hex> and 64-char aliases fit <= 103 bytes
 *    and complete real encrypted listenLocal + connectLocal round-trips (0700 dir, 0600 socket).
 * 3. Cross-process agreement: two separate processes with the same long CJK HOME derive the identical
 *    short socket path and exchange encrypted requests.
 * 4. Ultra-long HOME (>90B) falls back deterministically to tmpdir()/hb-<userTag>/h-<16hex>.sock
 *    (and /tmp/hb-<userTag>/h-<16hex>.sock if TMPDIR itself is too long), tightening loose dir modes to 0700.
 * 5. Medium-long HOME (>31B, where default >103B but ~/.hb <=103B) always selects ~/.hb before
 *    XDG_RUNTIME_DIR so listener and client agree even when one side lacks XDG_RUNTIME_DIR.
 *    For ultra-long HOME (even ~/.hb/<short>.sock >103B), valid absolute XDG_RUNTIME_DIR/hb beats
 *    tmpdir()/hb-<userTag>; relative/empty/root values are ignored.
 * 6. Malicious symlinked or unsafe directories (default, .hb, hb-<tag>, XDG_RUNTIME_DIR with or without
 *    trailing slash, XDG_RUNTIME_DIR/hb, world-writable/other-owned/non-existent XDG_RUNTIME_DIR) are
 *    rejected with E_LINK_UNAVAILABLE and never followed or written into.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os, { platform, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectLocal, listenLocal, LocalLinkError, resolveLocalLinkPath } from '../src/local-link.ts';

const PROTOCOL = 'hb-local-link/1';
const UNIX_PATH_MAX = 103;
const LOCAL_LINK_MODULE = fileURLToPath(new URL('../src/local-link.ts', import.meta.url));
const isWindows = platform() === 'win32';

function expectedShortAlias(alias: string): string {
  return `h-${createHash('sha256').update(`${PROTOCOL}|alias|${alias}`).digest('hex').slice(0, 16)}`;
}

function expectedUserTag(): string {
  let who = 'user';
  try {
    who = userInfo().username || who;
  } catch {
    if (typeof process.getuid === 'function') who = String(process.getuid());
  }
  return createHash('sha256').update(`${PROTOCOL}|user|${who.toLowerCase()}`).digest('hex').slice(0, 12);
}

function uniqueDeviceAlias(): string {
  return `hb-device-${randomBytes(16).toString('hex')}`;
}

function unique64Alias(): string {
  const prefix = `hb-max-${process.pid}-${randomBytes(6).toString('hex')}-`;
  return `${prefix}${'z'.repeat(64 - prefix.length)}`;
}

const cleanups: Array<() => Promise<void> | void> = [];
const origEnv = {
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  TMPDIR: process.env.TMPDIR,
};
let homeSpy: ReturnType<typeof vi.spyOn> | undefined;

function restoreEnvKey(key: 'XDG_RUNTIME_DIR' | 'TMPDIR'): void {
  const value = origEnv[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function setFakeHome(dir: string): void {
  homeSpy?.mockRestore();
  homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(dir);
  syncBuiltinESMExports();
}

/** Short /tmp base so test path lengths are deterministic regardless of host TMPDIR length. */
function makeShortRoot(prefix: string): string {
  const root = mkdtempSync(join('/tmp', prefix));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

async function roundTrip(alias: string, deviceKey?: Uint8Array): Promise<string> {
  const path = resolveLocalLinkPath(alias);
  expect(Buffer.byteLength(path, 'utf8')).toBeLessThanOrEqual(UNIX_PATH_MAX);
  expect(path.endsWith('.sock')).toBe(true);

  const serverCodes: string[] = [];
  const clientCodes: string[] = [];
  const listener = await listenLocal({
    name: alias,
    ...(deviceKey ? { deviceKey } : {}),
    onPair: async (peer) => {
      serverCodes.push(peer.code);
      return true;
    },
    handle: async (_peerId, body) => ({ pong: body }),
  });
  cleanups.push(() => listener.close());

  const dirStat = lstatSync(dirname(path));
  expect(dirStat.isDirectory()).toBe(true);
  expect(dirStat.mode & 0o777).toBe(0o700);

  const sockStat = lstatSync(path);
  expect(sockStat.isSocket()).toBe(true);
  expect(sockStat.mode & 0o777).toBe(0o600);

  const conn = await connectLocal({
    name: alias,
    ...(deviceKey ? { deviceKey } : {}),
    onCode: (code) => clientCodes.push(code),
    timeoutMs: 5000,
  });
  cleanups.push(() => conn.close());

  expect(clientCodes).toHaveLength(1);
  expect(serverCodes).toEqual(clientCodes);
  const reply = await conn.request({ hello: alias });
  expect(reply).toEqual({ pong: { hello: alias } });
  return path;
}

async function expectUnavailable(promise: Promise<unknown>): Promise<LocalLinkError> {
  const err = await promise.then(
    () => {
      throw new Error('expected E_LINK_UNAVAILABLE, but it succeeded');
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(LocalLinkError);
  expect((err as LocalLinkError).code).toBe('E_LINK_UNAVAILABLE');
  return err as LocalLinkError;
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  homeSpy?.mockRestore();
  homeSpy = undefined;
  syncBuiltinESMExports();
  restoreEnvKey('XDG_RUNTIME_DIR');
  restoreEnvKey('TMPDIR');
});

describe.skipIf(isWindows)('P1-5 POSIX unix socket sun_path limit & directory security', () => {
  it('keeps the legacy ~/.harness-bridge/link-v1/<alias>.sock path when it fits within 103 bytes', async () => {
    const shortHome = makeShortRoot('hs-');
    const xdgDir = mkdtempSync(join(shortHome, 'x'));
    setFakeHome(shortHome);

    const normalAlias = `hb-c-${randomBytes(4).toString('hex')}`;
    const deviceAlias = uniqueDeviceAlias();
    const expectedNormal = join(shortHome, '.harness-bridge', 'link-v1', `${normalAlias}.sock`);
    const expectedDevice = join(shortHome, '.harness-bridge', 'link-v1', `${deviceAlias}.sock`);
    expect(Buffer.byteLength(expectedNormal, 'utf8')).toBeLessThanOrEqual(UNIX_PATH_MAX);
    expect(Buffer.byteLength(expectedDevice, 'utf8')).toBeLessThanOrEqual(UNIX_PATH_MAX);

    // Even if XDG_RUNTIME_DIR is set, a fitting legacy path stays completely unchanged.
    process.env.XDG_RUNTIME_DIR = xdgDir;
    expect(resolveLocalLinkPath(normalAlias)).toBe(expectedNormal);
    expect(resolveLocalLinkPath(deviceAlias)).toBe(expectedDevice);

    const usedPath = await roundTrip(deviceAlias, randomBytes(32));
    expect(usedPath).toBe(expectedDevice);
    expect(lstatSync(join(shortHome, '.harness-bridge')).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(shortHome, '.harness-bridge', 'link-v1')).mode & 0o777).toBe(0o700);
    expect(readdirSync(xdgDir)).toEqual([]);
  });

  it('falls back cleanly into ~/.hb for a long ASCII HOME (>31B) with hb-device and 64-char aliases', async () => {
    delete process.env.XDG_RUNTIME_DIR;
    const root = makeShortRoot('ha-');
    const longHome = join(root, 'firstname.lastname.corp');
    mkdirSync(longHome, { recursive: true });
    expect(Buffer.byteLength(longHome, 'utf8')).toBe(38);
    setFakeHome(longHome);

    const deviceAlias = uniqueDeviceAlias();
    const legacyDevice = join(longHome, '.harness-bridge', 'link-v1', `${deviceAlias}.sock`);
    expect(Buffer.byteLength(legacyDevice, 'utf8')).toBeGreaterThan(UNIX_PATH_MAX);

    const devicePath = await roundTrip(deviceAlias, randomBytes(32));
    expect(devicePath).toBe(join(longHome, '.hb', `${deviceAlias}.sock`));

    const maxAlias = unique64Alias();
    expect(maxAlias).toHaveLength(64);
    const maxPath = await roundTrip(maxAlias);
    expect(maxPath).toBe(join(longHome, '.hb', `${expectedShortAlias(maxAlias)}.sock`));
  });

  it('handles an 8-CJK-character UTF-8 HOME with hb-device and 64-char aliases, including across two real OS processes', async () => {
    delete process.env.XDG_RUNTIME_DIR;
    const root = makeShortRoot('hc-');
    // 8 Chinese characters = 24 UTF-8 bytes; total home path is 39 UTF-8 bytes (>31B threshold).
    const cjkHome = join(root, '测试中文用户名八');
    mkdirSync(cjkHome, { recursive: true });
    expect(Buffer.byteLength(cjkHome, 'utf8')).toBe(39);
    setFakeHome(cjkHome);

    const deviceAlias = uniqueDeviceAlias();
    expect(Buffer.byteLength(join(cjkHome, '.harness-bridge', 'link-v1', `${deviceAlias}.sock`), 'utf8')).toBeGreaterThan(UNIX_PATH_MAX);
    const deviceKey = randomBytes(32);
    const devicePath = await roundTrip(deviceAlias, deviceKey);
    expect(devicePath).toBe(join(cjkHome, '.hb', `${deviceAlias}.sock`));

    const maxAlias = unique64Alias();
    expect(maxAlias).toHaveLength(64);
    const maxPath = await roundTrip(maxAlias);
    expect(maxPath).toBe(join(cjkHome, '.hb', `${expectedShortAlias(maxAlias)}.sock`));

    // Cross-process test: parent has XDG_RUNTIME_DIR set (like DSH), while child omits it
    // (like an MCP connector / doctor subprocess) — both still derive the identical ~/.hb path.
    const parentXdg = join(root, 'px');
    mkdirSync(parentXdg, { mode: 0o700 });
    process.env.XDG_RUNTIME_DIR = parentXdg;
    const crossAlias = uniqueDeviceAlias();
    const crossKey = randomBytes(32);
    const crossListener = await listenLocal({
      name: crossAlias,
      deviceKey: crossKey,
      onPair: async () => true,
      handle: async (_peer, body) => ({ fromParent: body }),
    });
    cleanups.push(() => crossListener.close());
    expect(dirname(resolveLocalLinkPath(crossAlias))).toBe(join(cjkHome, '.hb'));
    expect(readdirSync(parentXdg)).toEqual([]);

    const childCode = `
      import { connectLocal, resolveLocalLinkPath } from ${JSON.stringify(LOCAL_LINK_MODULE)};
      const key = Buffer.from(process.env.HB_TEST_KEY, 'hex');
      const alias = process.env.HB_TEST_ALIAS;
      const path = resolveLocalLinkPath(alias);
      const conn = await connectLocal({ name: alias, deviceKey: key, onCode: () => {}, timeoutMs: 5000 });
      try {
        const res = await conn.request({ ok: 'cjk-cross-process' });
        process.stdout.write(JSON.stringify({ path, res }));
      } finally {
        conn.close();
      }
    `;
    const childEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: cjkHome,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      HB_TEST_ALIAS: crossAlias,
      HB_TEST_KEY: crossKey.toString('hex'),
    };
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        process.execPath,
        ['--experimental-transform-types', '--no-warnings', '--input-type=module', '-e', childCode],
        { env: childEnv, timeout: 15_000 },
        (err, out, stderr) => {
          if (err) reject(new Error(`child failed: ${err.message}\n${stderr}`));
          else resolve(out);
        },
      );
    });
    const parsed = JSON.parse(stdout) as { path: string; res: unknown };
    expect(parsed.path).toBe(resolveLocalLinkPath(crossAlias));
    expect(Buffer.byteLength(parsed.path, 'utf8')).toBeLessThanOrEqual(UNIX_PATH_MAX);
    expect(parsed.res).toEqual({ fromParent: { ok: 'cjk-cross-process' } });
  });

  it('falls back to tmpdir()/hb-<userTag>/h-<16hex>.sock for ultra-long HOME (>90B) and tightens loose permissions', async () => {
    delete process.env.XDG_RUNTIME_DIR;
    const root = makeShortRoot('hu-');
    const isolatedTmp = join(root, 't');
    mkdirSync(isolatedTmp, { mode: 0o700 });
    process.env.TMPDIR = isolatedTmp;

    // Pre-create hb-<tag> with overly broad 0o755 permissions to verify tightening to 0o700.
    const tagDir = join(isolatedTmp, `hb-${expectedUserTag()}`);
    mkdirSync(tagDir, { mode: 0o755 });
    chmodSync(tagDir, 0o755);

    const ultraHome = join(root, 'u'.repeat(80));
    expect(Buffer.byteLength(ultraHome, 'utf8')).toBe(95);
    setFakeHome(ultraHome);

    const deviceAlias = uniqueDeviceAlias();
    const expectedPath = join(tagDir, `${expectedShortAlias(deviceAlias)}.sock`);
    expect(resolveLocalLinkPath(deviceAlias)).toBe(expectedPath);
    const usedPath = await roundTrip(deviceAlias, randomBytes(32));
    expect(usedPath).toBe(expectedPath);
    expect(lstatSync(tagDir).mode & 0o777).toBe(0o700);

    // Even if TMPDIR itself is >75B, fallback to /tmp/hb-<tag>/h-<16hex>.sock still works <= 103B.
    const absurdTmp = join(root, 't'.repeat(65));
    mkdirSync(absurdTmp, { recursive: true });
    process.env.TMPDIR = absurdTmp;
    const fallbackAlias = unique64Alias();
    const tmpFallbackPath = resolveLocalLinkPath(fallbackAlias);
    expect(tmpFallbackPath).toBe(join('/tmp', `hb-${expectedUserTag()}`, `${expectedShortAlias(fallbackAlias)}.sock`));
    expect(Buffer.byteLength(tmpFallbackPath, 'utf8')).toBeLessThanOrEqual(UNIX_PATH_MAX);
    await roundTrip(fallbackAlias);
  });

  it('prefers ~/.hb over XDG_RUNTIME_DIR for medium-long HOME, and uses XDG_RUNTIME_DIR before tmpdir() only when ~/.hb overflows 103B', async () => {
    const root = makeShortRoot('hx-');
    const mediumHome = join(root, 'firstname.lastname.xdg');
    mkdirSync(mediumHome, { recursive: true });
    const xdgDir = join(root, 'r');
    mkdirSync(xdgDir, { mode: 0o700 });
    const isolatedTmp = join(root, 't');
    mkdirSync(isolatedTmp, { mode: 0o700 });
    process.env.TMPDIR = isolatedTmp;
    setFakeHome(mediumHome);

    // 1. Medium-long HOME (default >103B, ~/.hb <=103B): with or without XDG_RUNTIME_DIR,
    //    both sides derive the exact same ~/.hb/... path and never touch XDG_RUNTIME_DIR.
    const mediumAlias = uniqueDeviceAlias();
    expect(Buffer.byteLength(join(mediumHome, '.harness-bridge', 'link-v1', `${mediumAlias}.sock`), 'utf8')).toBeGreaterThan(UNIX_PATH_MAX);
    delete process.env.XDG_RUNTIME_DIR;
    const withoutXdg = resolveLocalLinkPath(mediumAlias);
    process.env.XDG_RUNTIME_DIR = `${xdgDir}/`;
    const withXdg = resolveLocalLinkPath(mediumAlias);
    expect(withXdg).toBe(withoutXdg);
    expect(withXdg).toBe(join(mediumHome, '.hb', `${mediumAlias}.sock`));
    const usedMedium = await roundTrip(mediumAlias, randomBytes(32));
    expect(usedMedium).toBe(withXdg);
    expect(readdirSync(xdgDir)).toEqual([]);

    // 2. Ultra-long HOME (even ~/.hb/<short>.sock >103B): valid absolute XDG_RUNTIME_DIR/hb
    //    takes priority over tmpdir()/hb-<userTag>, with trailing slash normalized cleanly.
    const ultraHome = join(root, 'u'.repeat(80));
    mkdirSync(ultraHome, { recursive: true });
    setFakeHome(ultraHome);
    const deviceAlias = uniqueDeviceAlias();
    expect(Buffer.byteLength(join(ultraHome, '.hb', `${expectedShortAlias(deviceAlias)}.sock`), 'utf8')).toBeGreaterThan(UNIX_PATH_MAX);

    process.env.XDG_RUNTIME_DIR = `${xdgDir}/`;
    const expectedXdgPath = join(xdgDir, 'hb', `${deviceAlias}.sock`);
    const usedPath = await roundTrip(deviceAlias, randomBytes(32));
    expect(usedPath).toBe(expectedXdgPath);
    expect(lstatSync(join(xdgDir, 'hb')).mode & 0o777).toBe(0o700);

    // Long XDG_RUNTIME_DIR falls back to shortAlias inside XDG_RUNTIME_DIR/hb.
    const longXdg = join(root, 'x'.repeat(50));
    mkdirSync(longXdg, { mode: 0o700 });
    process.env.XDG_RUNTIME_DIR = longXdg;
    const longXdgAlias = uniqueDeviceAlias();
    const longXdgPath = await roundTrip(longXdgAlias);
    expect(longXdgPath).toBe(join(longXdg, 'hb', `${expectedShortAlias(longXdgAlias)}.sock`));

    // Relative, empty, or root XDG_RUNTIME_DIR must be ignored in favor of tmpdir()/hb-<userTag>.
    for (const badXdg of ['', 'relative/runtime', '/']) {
      process.env.XDG_RUNTIME_DIR = badXdg;
      const alias = uniqueDeviceAlias();
      const resolved = resolveLocalLinkPath(alias);
      expect(resolved).toBe(join(isolatedTmp, `hb-${expectedUserTag()}`, `${expectedShortAlias(alias)}.sock`));
      expect(Buffer.byteLength(resolved, 'utf8')).toBeLessThanOrEqual(UNIX_PATH_MAX);
    }
  });

  it('refuses symlinked or unsafe socket directories with E_LINK_UNAVAILABLE and never creates files in targets', async () => {
    const root = makeShortRoot('he-');
    const victim = join(root, 'v');
    mkdirSync(victim, { mode: 0o700 });
    const dummyOpts = (name: string) => ({
      name,
      onPair: async () => false,
      handle: async () => null,
    });

    // 1. Default ~/.harness-bridge is a symlink.
    delete process.env.XDG_RUNTIME_DIR;
    const shortHome = join(root, 's');
    mkdirSync(shortHome, { mode: 0o700 });
    symlinkSync(victim, join(shortHome, '.harness-bridge'));
    setFakeHome(shortHome);
    await expectUnavailable(listenLocal(dummyOpts(`hb-s1-${randomBytes(4).toString('hex')}`)));
    expect(readdirSync(victim)).toEqual([]);

    // 2. Fallback ~/.hb is a symlink.
    const longHome = join(root, 'firstname.lastname.sec');
    mkdirSync(longHome, { recursive: true });
    symlinkSync(victim, join(longHome, '.hb'));
    setFakeHome(longHome);
    const devAlias1 = uniqueDeviceAlias();
    const err2 = await expectUnavailable(listenLocal(dummyOpts(devAlias1)));
    expect(readdirSync(victim)).toEqual([]);
    expect(err2.message).not.toContain(devAlias1);

    // 3. Fallback tmpdir()/hb-<userTag> is a symlink.
    const isolatedTmp = join(root, 't');
    mkdirSync(isolatedTmp, { mode: 0o700 });
    process.env.TMPDIR = isolatedTmp;
    symlinkSync(victim, join(isolatedTmp, `hb-${expectedUserTag()}`));
    const ultraHome = join(root, 'u'.repeat(80));
    setFakeHome(ultraHome);
    await expectUnavailable(listenLocal(dummyOpts(uniqueDeviceAlias())));
    expect(readdirSync(victim)).toEqual([]);

    // 4. XDG_RUNTIME_DIR itself is a symlink (including with trailing slash!).
    const xdgLink = join(root, 'xl');
    symlinkSync(victim, xdgLink);
    process.env.XDG_RUNTIME_DIR = `${xdgLink}/`;
    await expectUnavailable(listenLocal(dummyOpts(uniqueDeviceAlias())));
    expect(readdirSync(victim)).toEqual([]);

    // 5. XDG_RUNTIME_DIR is a real dir, but XDG_RUNTIME_DIR/hb is a symlink.
    const realXdg = join(root, 'xr');
    mkdirSync(realXdg, { mode: 0o700 });
    symlinkSync(victim, join(realXdg, 'hb'));
    process.env.XDG_RUNTIME_DIR = realXdg;
    await expectUnavailable(listenLocal(dummyOpts(uniqueDeviceAlias())));
    expect(readdirSync(victim)).toEqual([]);

    // 6. XDG_RUNTIME_DIR is world-writable (0o777) or owned by another user (/tmp).
    const looseXdg = join(root, 'xw');
    mkdirSync(looseXdg, { mode: 0o777 });
    chmodSync(looseXdg, 0o777);
    process.env.XDG_RUNTIME_DIR = looseXdg;
    await expectUnavailable(listenLocal(dummyOpts(uniqueDeviceAlias())));
    expect(existsSync(join(looseXdg, 'hb'))).toBe(false);

    process.env.XDG_RUNTIME_DIR = '/tmp';
    await expectUnavailable(listenLocal(dummyOpts(uniqueDeviceAlias())));

    // 7. Non-existent XDG_RUNTIME_DIR is refused without creating it.
    const missingXdg = join(root, 'xm');
    process.env.XDG_RUNTIME_DIR = missingXdg;
    await expectUnavailable(listenLocal(dummyOpts(uniqueDeviceAlias())));
    expect(existsSync(missingXdg)).toBe(false);
  });
});
