/** 0.6.4: what a first-time user ran into in a terminal. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { enrollDevice } from '../src/remembered-device.ts'

const cli = fileURLToPath(new URL('../src/subscription-cli.ts', import.meta.url))
let home: string, dsh: string
beforeEach(() => {
  home = mkdtempSync(join(realpathSync(tmpdir()), 'hb206-'))
  dsh = join(home, '.dsh')
  mkdirSync(join(dsh, 'state', 'harness-bridge'), { recursive: true, mode: 0o700 })
})
afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }))

function init(...args: string[]) {
  const { SystemRoot, PATH } = process.env
  const run = spawnSync(process.execPath, ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', cli, 'init', ...args], {
    cwd: home, encoding: 'utf8', windowsHide: true, timeout: 20_000,
    env: { SystemRoot, PATH, HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), TEMP: home, TMP: home, DSH_HOME: dsh, HB_LANG: 'zh' },
  })
  return { status: run.status, out: run.stdout, err: run.stderr }
}
const save = (profile?: string) => enrollDevice(join(dsh, 'state', 'harness-bridge'), 'session-1', true, Date.now, profile)

describe('saved access is offered instead of a code each time', () => {
  it('for the tool that has it, and only that one', () => {
    save('hermes'); save()
    expect(init('--client', 'hermes').out).toContain('加上 --remembered 就能直接用')
    expect(init('--client', 't3', '--lang', 'en').out).toContain('already has saved access in DSH. Add --remembered')
    for (const args of [['--client', 'hermes', '--remembered'], ['--client', 'cursor']]) expect(init(...args).out).not.toContain('留了授权')
  })

  it('says how to replace an entry that was just written without it', () => {
    save('cursor')
    const file = join(home, 'mcp.json'), args = ['--client', 'cursor', '--config', file]
    expect(init(...args, '--write').out).toContain('把刚才命令里的 --write 换成 --remove 运行一次，再用 --write --remembered 重新添加')
    init(...args, '--remove')
    expect(init(...args, '--write', '--remembered').status).toBe(0)
  })

  it('is about this computer, not another one or a folder on the network', () => {
    save('cursor')
    const other = process.platform === 'win32' ? ['posix', '/usr/bin/node', '/opt/dsh-bridge.mjs'] : ['win32', 'C:\\node.exe', 'C:\\dsh-bridge.mjs']
    expect(init('--client', 'cursor', '--platform', other[0]!, '--node', other[1]!, '--entry', other[2]!).out).not.toContain('留了授权')
    mkdirSync(join(home, '.cursor'))
    expect(init('--detect', '--platform', other[0]!).out).not.toContain('--remembered')
  })

  it('a damaged folder of named tools does not hide what T3 has', () => {
    save()
    writeFileSync(join(dsh, 'state', 'harness-bridge', 'profiles'), '')
    expect(init('--client', 't3').out).toContain('留了授权')
  })

  it('--detect prints the command that uses it', () => {
    mkdirSync(join(home, '.cursor')); mkdirSync(join(home, '.codex'))
    save('cursor')
    const { clients } = JSON.parse(init('--detect', '--json').out) as { clients: { id: string; command: string }[] }
    const command = (id: string) => clients.find(c => c.id === id)?.command
    expect(command('cursor')).toContain('--client cursor --remembered')
    expect(command('codex')).toMatch(/--client codex --lang/)
  })
})

describe('Claude Code', () => {
  it('the corrected command keeps --remembered', () => {
    const tried = (...more: string[]) => init('--client', 'claude-code', ...more, '--config', join(home, '.mcp.json'), '--dry-run')
    expect(tried('--remembered').err).toContain('--project --remembered --config')
    expect(tried('--lang', 'en').err).toContain('--project --config')
    expect(tried('--remembered', '--profile', 'claude-code', '--lang', 'en').err).toContain('keep your other options')
  })

  it('says the scope applies to removing it too', () => {
    expect(init('--client', 'claude-code').out).toContain('把 --scope local 换成 --scope user，移除时也要换。')
  })

  it('--detect says which file --write changes, below the commands', () => {
    mkdirSync(join(home, '.claude'))
    const lines = init('--detect').out.trimEnd().split('\n')
    expect(lines.find(l => l.includes('--client claude-code'))).toMatch(/^ {4}node dsh-bridge\.mjs [ -~]+$/)
    expect(lines.at(-1)).toBe('Claude Code 写的是项目里的 .mcp.json，还要加 --project。')
  })
})

describe('after a change to the settings file', () => {
  it('says how to check that it worked', () => {
    const file = join(home, 'mcp.json')
    expect(init('--client', 'cursor', '--config', file, '--write').out).toContain('下一步：完全退出 Cursor 再打开，让它调用一次 bridge_health。')
    expect(init('--client', 'cursor', '--config', file, '--remove').out).not.toContain('bridge_health')
  })

  it.each([['cursor', 'mcp.json', '或手工删掉文件里的 dsh-bridge'], ['codex', 'config.toml', 'codex mcp remove dsh-bridge']])('an entry added to %s by another Node is refused for that reason alone', (client, name, how) => {
    const file = join(home, name)
    init('--client', client, '--config', file, '--write')
    const written = readFileSync(file, 'utf8').replace(JSON.stringify(process.execPath), JSON.stringify(join(home, 'dsh-node.exe')))
    writeFileSync(file, written)
    const { status, err } = init('--client', client, '--config', file, '--remove')
    expect(status).toBe(2)
    expect(err).toContain('请换成条目里写的 Node 和参数再运行，或手工')
    expect(err).toContain(how)
    expect(err).not.toMatch(/owner-device|撤销配对|dsh-node/)
    expect(readFileSync(file, 'utf8')).toBe(written)
  })
})

describe('a mistyped command', () => {
  it.each([
    [['--clinet', 'codex'], '你要找的是不是 --client？'],
    [['--clinet=codex', '--lang', 'en'], 'Did you mean --client?'],
    [['--detect', '--remebered'], '你要找的是不是 --remembered？'],
    [['--detcet'], '你要找的是不是 --detect？'],
    [['codex'], '要选工具请写 --client codex。'],
    [['aider'], '要选工具请写 --client aider。'],
    [['Claude', '--lang', 'en'], 'To choose a tool, write --client claude-code.'],
    [['--client', 'codex', 'extra words'], '多了参数。路径含空格时'],
  ] as const)('%j', (args, said) => {
    const { status, err } = init(...args)
    expect(status).toBe(2)
    expect(err).toContain(said)
  })

  it('is never repeated back, in case it holds a key', () => {
    for (const args of [['--sk-live-123', 'x'], ['sk-live-123']]) expect(init(...args).err).not.toContain('sk-live')
    for (const [typed, ...rest] of [['--clinet', 'codex'], ['--remebered', '--detect'], ['curosr']]) {
      const { err } = init(typed!, ...rest)
      expect(err).toMatch(/你要找的是不是|要选工具请写/)
      expect(err).not.toContain(typed!.replace('--', ''))
    }
  })
})
