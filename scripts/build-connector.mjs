#!/usr/bin/env node
/**
 * T3 侧连接器与诊断入口的离线构建：单文件 ESM，Node 24（DSH 自带的 node.exe）直接运行。
 *
 *   node scripts/build-connector.mjs <版本> [--out <目录>] [--release] [--allow-missing doctor]
 *
 * 入口与产物在同一目录（诊断脚本按相对路径启动同目录的 dsh-bridge.mjs）：
 *   src/subscription-cli.ts      → dsh-bridge.mjs       T3 的 MCP stdio 入口（真实订阅，Desktop 目标）
 *   scripts/desktop-session.mjs  → desktop-session.mjs  单次 Desktop 诊断
 *   scripts/doctor.mjs           → doctor.mjs           一条命令查故障（内部引用 ../src/*.ts）
 *   scripts/owner-device.mjs     → owner-device.mjs     持久化设备的本机管理（引用 ../src/remembered-device.ts）；
 *                                                       只打包、静态检查，构建与发行检查从不运行它
 * 不带 --out 时写到 dist/subscription/（只替换这些构建产物；已安装到
 * DSH-Bridge\connector\current 的副本不受影响）。
 * .ts 依赖与第三方包由项目现有的 esbuild 打进单文件；__HB_VERSION__ 写入发行版本号。
 * 连接器不得包含模拟器、独立 ACP 通道或 vendor 中的模拟副本；有任一项不通过则一个文件都不写。
 */
import {build, transform, version as esbuildVersion} from 'esbuild'
import {mkdir, writeFile, rename} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'

export const PROJECT = fileURLToPath(new URL('..', import.meta.url))
export const DEFAULT_VERSION = '0.2.16'
export const VERSION_PATTERN = /^(?:0\.[2-9]|[1-9]\d*\.(?:0|[1-9]\d*))\.(?:0|[1-9]\d*)$/
/**
 * `optional` names an entry a caller may accept as missing (`--allow-missing doctor`).
 * `run: false` marks a tool that no build or release check may execute.
 */
export const CONNECTOR_ENTRIES = [
  {file: 'dsh-bridge.mjs', source: 'src/subscription-cli.ts', role: 'mcp'},
  {file: 'desktop-session.mjs', source: 'scripts/desktop-session.mjs', role: 'diagnostic'},
  {file: 'doctor.mjs', source: 'scripts/doctor.mjs', role: 'diagnostic', optional: 'doctor'},
  {file: 'owner-device.mjs', source: 'scripts/owner-device.mjs', role: 'owner-maintenance', optional: 'owner-device', run: false},
]
/** Simulation, independent ACP channel and the vendored simulator copy: never in the T3 connector. */
export const CONNECTOR_SIM_INPUTS = [/^src\/index\.ts$/, /^src\/cli\.ts$/, /^src\/acp-[^/]+$/, /^src\/independent\.ts$/, /^src\/broker\.ts$/, /^vendor\//]
const BANNER = "import { createRequire as __make } from 'node:module'; const require=__make(import.meta.url);"
const fmt = m => m.text + (m.location ? ` @ ${m.location.file}:${m.location.line}` : '')

/**
 * Bundle every connector entry for `version` into `out`. All entries are built and checked
 * in memory first; files are replaced one by one (temporary file, then rename) only if all pass.
 * @param opts.release - a release candidate: a missing optional entry is an error unless allowed
 * @param opts.allowMissing - optional entries accepted as missing or unbuildable ('doctor')
 */
export async function buildConnector({version = DEFAULT_VERSION, out = join(PROJECT, 'dist', 'subscription'), release = false, allowMissing = new Set()} = {}) {
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) throw Error(`VERSION 需要正式发行版本号（0.2.x–0.9.x 或 1+.x.y，收到 ${JSON.stringify(version)}）`)
  const findings = {errors: [], warnings: [], notes: []}
  const built = [], missing = []
  for (const entry of CONNECTOR_ENTRIES) {
    const absent = !existsSync(join(PROJECT, entry.source))
    let result, failure
    if (!absent) {
      try {
        result = await build({absWorkingDir: PROJECT, entryPoints: [entry.source], bundle: true, format: 'esm', platform: 'node', target: 'node24',
          charset: 'utf8', legalComments: 'inline', banner: {js: BANNER}, define: {__HB_VERSION__: JSON.stringify(version)},
          write: false, metafile: true, logLevel: 'silent'})
      } catch (e) {
        failure = e.errors?.map(fmt).join('；') ?? e.message
      }
    }
    if (absent || failure) {
      const why = absent ? `${entry.source} 不存在` : `${entry.source} 编译失败：${failure}`
      const owner = entry.owner ? `（${entry.owner}）` : ''
      if (entry.optional && (!release || allowMissing.has(entry.optional))) {
        findings.warnings.push(`MISSING ${entry.file} 未打包：${why}${owner}`)
        missing.push({file: entry.file, source: entry.source, owner: entry.owner ?? null, reason: absent ? 'absent' : 'build-failed'})
      } else {
        findings.errors.push(`MISSING ${entry.file}：${why}${owner}` + (entry.optional ? `；确认缺省可加 --allow-missing ${entry.optional}` : ''))
      }
      continue
    }
    for (const w of result.warnings) findings.warnings.push(`ESBUILD ${entry.file}: ${fmt(w)}`)
    const text = result.outputFiles[0].text
    const inputs = Object.keys(result.metafile.inputs)
    for (const p of inputs) if (CONNECTOR_SIM_INPUTS.some(re => re.test(p))) findings.errors.push(`SIM_MODULE ${entry.file} 含模拟或独立通道模块 ${p}`)
    // Comments are dropped so only code counts.
    const code = (await transform(text, {loader: 'js', minifyWhitespace: true, legalComments: 'none', charset: 'utf8', logLevel: 'silent'})).code
    if (/(?<![\w$])__HB_VERSION__(?![\w$])/.test(code)) findings.errors.push(`DEFINE ${entry.file} 未替换 __HB_VERSION__`)
    if (/function\s*\*?\s*installSimulation\d*\s*\(|本次只验证线路选择/.test(code)) findings.errors.push(`SIM_TEXT ${entry.file} 含模拟器定义或内置模拟回复`)
    if (/StdioClientTransport/.test(code) && /process\.execPath/.test(code) && !/ELECTRON_RUN_AS_NODE/.test(code)) {
      findings.warnings.push(`ELECTRON_SPAWN ${entry.file} 以 process.execPath 经 MCP stdio 启动 dsh-bridge.mjs，SDK 只继承白名单环境变量，` +
        `未显式传 ELECTRON_RUN_AS_NODE=1；在 Electron（以 Node 方式）运行时会拉起桌面程序而不是连接器${entry.owner ? `（${entry.owner}）` : ''}`)
    }
    built.push({...entry, text, inputs, bytes: Buffer.byteLength(text)})
  }
  if (findings.errors.length) {
    throw Object.assign(Error('GATE connector 未通过：\n  - ' + findings.errors.join('\n  - ')), {findings})
  }
  await mkdir(out, {recursive: true})
  for (const b of built) {
    const tmp = join(out, `.${b.file}.${process.pid}.tmp`)
    await writeFile(tmp, b.text)
    await rename(tmp, join(out, b.file))
  }
  return {version, out, esbuild: esbuildVersion, entries: built.map(({text, ...rest}) => rest), missing, findings}
}

function isMain(url) {
  if (!process.argv[1]) return false
  const a = resolve(process.argv[1]), b = fileURLToPath(url)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

if (isMain(import.meta.url)) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {
      out: {type: 'string'}, release: {type: 'boolean', default: false}, 'allow-missing': {type: 'string', default: ''},
    }})
    if (positionals.length > 1) throw Error('ARGS 多余的参数：' + positionals.slice(1).join(' '))
    const r = await buildConnector({
      version: positionals[0] ?? DEFAULT_VERSION,
      out: values.out === undefined ? undefined : resolve(values.out),
      release: values.release,
      allowMissing: new Set(values['allow-missing'].split(',').map(s => s.trim()).filter(Boolean)),
    })
    for (const w of r.findings.warnings) console.warn('警告 ' + w)
    for (const e of r.entries) console.log(e.file, e.bytes)
  } catch (e) {
    console.error(e?.message ?? String(e))
    process.exitCode = 1
  }
}
