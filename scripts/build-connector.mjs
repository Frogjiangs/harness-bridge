#!/usr/bin/env node
/**
 * T3 侧连接器与诊断入口的离线构建：同目录 ESM，Node 24（DSH 自带的 node.exe）直接运行。
 *
 *   node scripts/build-connector.mjs [<版本>] [--out <目录>] [--release] [--allow-missing doctor]
 *
 * 入口与产物在同一目录（诊断脚本按相对路径启动同目录的 dsh-bridge.mjs）：
 *   src/subscription-cli.ts      → dsh-bridge.mjs       T3 的 MCP stdio 入口（真实订阅，Desktop 目标）
 *   src/peer-cli.ts              → peer-bridge.mjs      仅在执行 peer 子命令时加载
 *   scripts/doctor.mjs           → doctor.mjs           一条命令查故障（内部引用 ../src/*.ts）
 *   scripts/owner-device.mjs     → owner-device.mjs     持久化设备的本机管理（引用 ../src/remembered-device.ts）；
 *                                                       只打包、静态检查，构建与发行检查从不运行它
 * 不带 --out 时写到 dist/subscription/（只替换这些构建产物；已安装到固定连接器目录如
 * %LOCALAPPDATA%\DSH-Bridge\connector\current\ 的副本不受影响）。发行候选请用 release-live.mjs，
 * 它写到 release/desktop-<版本>/connector/。
 * 其余 .ts 依赖与第三方包由项目现有的 esbuild 打进各入口；__HB_VERSION__ 写入发行版本号或开发标识。
 * 未传版本号时写入清晰的开发标识 0.0.0-dev（不会再悄悄写成过时的旧版本号）；正式发行须显式传版本。
 * 连接器不得包含模拟器或 vendor 中的模拟副本；有任一项不通过则一个文件都不写。
 */
import {build, transform, version as esbuildVersion} from 'esbuild'
import {mkdir, writeFile, rename} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'

export const PROJECT = fileURLToPath(new URL('..', import.meta.url))
/** 未显式指定版本号的本地开发构建标识（dev 预发布段不触发版本不匹配提醒）。 */
export const DEV_VERSION = '0.0.0-dev'
export const VERSION_PATTERN = /^(?:0\.[2-9]|[1-9]\d*\.(?:0|[1-9]\d*))\.(?:0|[1-9]\d*)$/
/**
 * `optional` names an entry a caller may accept as missing (`--allow-missing doctor`).
 * `run: false` marks a tool that no build or release check may execute.
 */
export const CONNECTOR_ENTRIES = [
  {file: 'dsh-bridge.mjs', source: 'src/subscription-cli.ts', role: 'mcp'},
  {file: 'doctor.mjs', source: 'scripts/doctor.mjs', role: 'diagnostic', optional: 'doctor'},
  {file: 'owner-device.mjs', source: 'scripts/owner-device.mjs', role: 'owner-maintenance', optional: 'owner-device', run: false},
  {file: 'peer-bridge.mjs', source: 'src/peer-cli.ts', role: 'peer', run: false},
]
// Keep the source CLI usable directly in Node. Only the shipped MCP entry resolves this import to a sibling.
const peerModule = {
  name: 'peer-module',
  setup(builder) {
    builder.onResolve({filter: /^\.\/peer-cli\.ts$/}, ({kind}) =>
      kind === 'dynamic-import' ? {path: './peer-bridge.mjs', external: true} : undefined)
  },
}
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
export async function buildConnector({version, out = join(PROJECT, 'dist', 'subscription'), release = false, allowMissing = new Set()} = {}) {
  const devBuild = version === undefined
  if (devBuild && release) throw Error('VERSION 发行构建需要显式传入正式版本号。Specify a version for --release.')
  const effectiveVersion = devBuild ? DEV_VERSION : version
  if (!devBuild && (typeof effectiveVersion !== 'string' || !VERSION_PATTERN.test(effectiveVersion))) throw Error('VERSION 需要正式发行版本号。Use a release version (0.2.x–0.9.x or 1+.x.y).')
  const findings = {errors: [], warnings: [], notes: []}
  if (devBuild) findings.warnings.push(`DEV_VERSION 未指定版本号，使用开发版本 ${DEV_VERSION}。No version specified. Using development build ${DEV_VERSION}.`)
  const built = [], missing = []
  for (const entry of CONNECTOR_ENTRIES) {
    const absent = !existsSync(join(PROJECT, entry.source))
    let result, failure
    if (!absent) {
      try {
        result = await build({absWorkingDir: PROJECT, entryPoints: [entry.source], bundle: true, format: 'esm', platform: 'node', target: 'node24',
          plugins: entry.role === 'mcp' ? [peerModule] : [],
          alias: entry.role === 'owner-maintenance' || entry.role === 'peer' ? {'node:sqlite': './scripts/owner-sqlite.mjs'} : {},
          charset: 'utf8', legalComments: 'inline', banner: {js: BANNER}, define: {__HB_VERSION__: JSON.stringify(effectiveVersion)},
          write: false, metafile: true, logLevel: 'silent'})
      } catch (e) {
        failure = e.errors?.map(fmt).join('；') ?? e.message
      }
    }
    if (absent || failure) {
      const why = absent ? `${entry.source} 不存在 / missing` : `${entry.source} 编译失败 / build failed: ${failure}`
      if (entry.optional && (!release || allowMissing.has(entry.optional))) {
        findings.warnings.push(`MISSING ${entry.file} 未打包 / omitted: ${why}`)
        missing.push({file: entry.file, source: entry.source, owner: entry.owner ?? null, reason: absent ? 'absent' : 'build-failed'})
      } else {
        findings.errors.push(`MISSING ${entry.file}：${why}` + (entry.optional ? `。允许缺省 / To allow omission, add --allow-missing ${entry.optional}` : ''))
      }
      continue
    }
    for (const w of result.warnings) findings.warnings.push(`ESBUILD ${entry.file}: ${fmt(w)}`)
    const text = result.outputFiles[0].text
    const inputs = Object.keys(result.metafile.inputs)
    for (const p of inputs) {
      // Only the opt-in peer receiver uses the stdio client. Keep the ACP host and simulator out.
      if (entry.role === 'peer' && p === 'src/acp-client.ts') continue
      if (CONNECTOR_SIM_INPUTS.some(re => re.test(p))) findings.errors.push(`SIM_MODULE ${entry.file} 含模拟或独立通道模块 / Simulation or standalone module: ${p}`)
    }
    // Comments are dropped so only code counts.
    const code = (await transform(text, {loader: 'js', minifyWhitespace: true, legalComments: 'none', charset: 'utf8', logLevel: 'silent'})).code
    if (/(?<![\w$])__HB_VERSION__(?![\w$])/.test(code)) findings.errors.push(`DEFINE ${entry.file} 未替换版本号 / Unresolved __HB_VERSION__`)
    if (/function\s*\*?\s*installSimulation\d*\s*\(|本次只验证线路选择/.test(code)) findings.errors.push(`SIM_TEXT ${entry.file} 含模拟器定义或内置模拟回复 / Simulator code or mock reply found`)
    if (/StdioClientTransport/.test(code) && /process\.execPath/.test(code) && !/ELECTRON_RUN_AS_NODE/.test(code)) {
      findings.warnings.push(`ELECTRON_SPAWN ${entry.file} 以 process.execPath 经 MCP stdio 启动 dsh-bridge.mjs，SDK 只继承白名单环境变量，` +
        '未显式传 ELECTRON_RUN_AS_NODE=1，Electron 会拉起桌面程序。Set ELECTRON_RUN_AS_NODE=1 to start the connector instead of the desktop app.')
    }
    built.push({...entry, text, inputs, bytes: Buffer.byteLength(text)})
  }
  if (findings.errors.length) {
    throw Object.assign(Error('GATE connector 未通过 / build failed:\n  - ' + findings.errors.join('\n  - ')), {findings})
  }
  await mkdir(out, {recursive: true})
  for (const b of built) {
    const tmp = join(out, `.${b.file}.${process.pid}.tmp`)
    await writeFile(tmp, b.text)
    await rename(tmp, join(out, b.file))
  }
  return {version: effectiveVersion, out, esbuild: esbuildVersion, entries: built.map(({text, ...rest}) => rest), missing, findings}
}

function isMain(url) {
  if (!process.argv[1]) return false
  const a = resolve(process.argv[1]), b = fileURLToPath(url)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

const USAGE = `离线构建连接器与诊断工具 / Build the connector and diagnostics offline (Node 24)

用法 / Usage
  node scripts/build-connector.mjs [<version>] [--out <dir>] [--release] [--allow-missing doctor]
  不传版本号时使用开发版本 ${DEV_VERSION}。Omit the version for a ${DEV_VERSION} development build.

  --out <dir>              输出目录 / Output directory (default dist/subscription/)
  --release                发行构建需指定版本并包含所有入口 / Require a version and all entries
  --allow-missing <names>  可缺省的入口，逗号分隔 / Optional entries, comma-separated (doctor, owner-device)
  -h, --help               显示帮助 / Show help`

if (isMain(import.meta.url)) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {
      out: {type: 'string'}, release: {type: 'boolean', default: false}, 'allow-missing': {type: 'string', default: ''},
      help: {type: 'boolean', short: 'h', default: false},
    }})
    if (values.help) {
      console.log(USAGE)
    } else {
      if (positionals.length > 1) throw Error('ARGS 只能指定一个版本号。Specify just one version.')
      const r = await buildConnector({
        version: positionals[0],
        out: values.out === undefined ? undefined : resolve(values.out),
        release: values.release,
        allowMissing: new Set(values['allow-missing'].split(',').map(s => s.trim()).filter(Boolean)),
      })
      for (const w of r.findings.warnings) console.warn('警告 / Warning · ' + w)
      for (const e of r.entries) console.log(e.file, e.bytes)
    }
  } catch (e) {
    console.error(e?.message ?? String(e))
    process.exitCode = 1
  }
}
