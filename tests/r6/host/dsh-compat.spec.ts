import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

type ParsedSemver = { major: number; minor: number; patch: number; pre: (number | string)[] }

function parseSemver(v: string): ParsedSemver {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+.*)?$/.exec(v.trim())
  if (!m) throw new Error(`Invalid semver: ${v}`)
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.').map(p => (/^\d+$/.test(p) ? Number(p) : p)) : [],
  }
}

function cmpSemver(a: ParsedSemver, b: ParsedSemver): number {
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (a[k] !== b[k]) return a[k] - b[k]
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x - y
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x < y ? -1 : 1
  }
  return 0
}

/** Matches semver.satisfies(version, range, { includePrerelease: true }) as used by @deepseek-ai/dsh-app-boot. */
function satisfiesIncludePrerelease(version: string, range: string): boolean {
  const v = parseSemver(version)
  return range.split('||').some(branch => {
    const tokens = branch.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return false
    return tokens.every(tok => {
      if (tok.startsWith('^')) {
        const lo = parseSemver(tok.slice(1))
        const hi: ParsedSemver = lo.major > 0
          ? { major: lo.major + 1, minor: 0, patch: 0, pre: [0] }
          : lo.minor > 0
            ? { major: 0, minor: lo.minor + 1, patch: 0, pre: [0] }
            : { major: 0, minor: 0, patch: lo.patch + 1, pre: [0] }
        return cmpSemver(v, lo) >= 0 && cmpSemver(v, hi) < 0
      }
      if (tok.startsWith('~')) {
        const lo = parseSemver(tok.slice(1))
        const hi: ParsedSemver = { major: lo.major, minor: lo.minor + 1, patch: 0, pre: [0] }
        return cmpSemver(v, lo) >= 0 && cmpSemver(v, hi) < 0
      }
      if (tok.startsWith('>=')) return cmpSemver(v, parseSemver(tok.slice(2))) >= 0
      if (tok.startsWith('<=')) return cmpSemver(v, parseSemver(tok.slice(2))) <= 0
      if (tok.startsWith('>')) return cmpSemver(v, parseSemver(tok.slice(1))) > 0
      if (tok.startsWith('<')) return cmpSemver(v, parseSemver(tok.slice(1))) < 0
      return cmpSemver(v, parseSemver(tok.replace(/^=/, ''))) === 0
    })
  })
}

const manifestPath = fileURLToPath(new URL('../../../package.json', import.meta.url))

describe('DSH 0.3 (from rc.2) and 0.4 (from rc.1) manifest compatibility', () => {
  const pkg = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    engines: { dsh: string }
    peerDependencies: Record<string, string>
  }

  it('engines.dsh accepts DSH 0.3 from rc.2 on and 0.4 from rc.1 on, and nothing before or after', () => {
    expect(satisfiesIncludePrerelease('0.3.0-rc.2', pkg.engines.dsh)).toBe(true)
    expect(satisfiesIncludePrerelease('0.3.0-rc.3', pkg.engines.dsh)).toBe(true)
    expect(satisfiesIncludePrerelease('0.3.0', pkg.engines.dsh)).toBe(true)
    expect(satisfiesIncludePrerelease('0.3.0-rc.1', pkg.engines.dsh)).toBe(false)
    expect(satisfiesIncludePrerelease('0.3.0-rc.5', pkg.engines.dsh)).toBe(true)
    expect(satisfiesIncludePrerelease('0.4.0-rc.1', pkg.engines.dsh)).toBe(true)
    expect(satisfiesIncludePrerelease('0.4.0', pkg.engines.dsh)).toBe(true)
    expect(satisfiesIncludePrerelease('0.4.0-alpha.3', pkg.engines.dsh)).toBe(false)
    expect(satisfiesIncludePrerelease('0.5.0-rc.1', pkg.engines.dsh)).toBe(false)
  })

  it('peerDependencies accept the @deepseek-ai/dsh-* packages and the cordis of both lines', () => {
    for (const [name, range] of Object.entries(pkg.peerDependencies)) {
      if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) {
        expect(satisfiesIncludePrerelease('0.3.0-rc.2', range), `${name} on rc.2`).toBe(true)
        expect(satisfiesIncludePrerelease('0.3.0-rc.3', range), `${name} on rc.3`).toBe(true)
        expect(satisfiesIncludePrerelease('0.4.0-rc.1', range), `${name} on 0.4.0-rc.1`).toBe(true)
        expect(satisfiesIncludePrerelease('0.5.0', range), `${name} rejects 0.5.0`).toBe(false)
      }
      if (name === '@deepseek-ai/cordis') {
        expect(satisfiesIncludePrerelease('4.2.0', range), 'cordis 4.2.0').toBe(true)
        expect(satisfiesIncludePrerelease('4.2.1', range), 'cordis 4.2.1').toBe(true)
        expect(satisfiesIncludePrerelease('4.3.0', range), 'cordis 4.3.0').toBe(true)
        expect(satisfiesIncludePrerelease('5.0.0', range), 'cordis rejects 5.0.0').toBe(false)
      }
    }
  })
})
