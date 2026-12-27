// R6 / H01: on Windows a read-only pipe handle (no write access at all) still takes a pre-pairing
// slot, and the listener's pipe keeps Windows' default DACL. Throwaway pipe name; one PowerShell
// child of this test, ended by PID. No DSH, profile, model or network.
// Expected to FAIL while read-only handles count as pending connections.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { connectLocal, listenLocal, resolveLocalLinkPath, type LocalLinkError } from '../../../../src/local-link.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()?.() })

describe.runIf(process.platform === 'win32')('H01-4 read-only handles hold the pairing slots', () => {
  it('four read-only handles lock the key holder out; the pipe ACL is reported', { timeout: 20_000 }, async () => {
    const name = `hb-h01-ro-${process.pid}-${randomBytes(4).toString('hex')}`
    const key = randomBytes(32)
    const server = await listenLocal({ name, deviceKey: key, onPair: async () => true, handle: async () => 'pong' })
    cleanups.push(() => server.close())
    const pipe = resolveLocalLinkPath(name).replace(/^\\\\\.\\pipe\\/, '')
    const script = [
      `$n='${pipe}'`,
      `try { (Get-Acl ('\\\\.\\pipe\\' + $n)).Access | ForEach-Object { 'ACL ' + $_.IdentityReference + ' | ' + $_.FileSystemRights + ' | ' + $_.AccessControlType } } catch { 'ACL unavailable: ' + $_.Exception.Message }`,
      `$held=@(); for($i=0;$i -lt 4;$i++){ $p=New-Object System.IO.Pipes.NamedPipeClientStream('.', $n, [System.IO.Pipes.PipeDirection]::In); $p.Connect(3000); $held+=$p }`,
      `'HELD ' + $held.Count`,
      `[Console]::Out.Flush(); Start-Sleep -Seconds 8`,
    ].join('\n')
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { stdio: ['pipe', 'pipe', 'pipe'] })
    cleanups.push(() => { if (child.exitCode === null && child.pid) process.kill(child.pid) })
    let out = ''
    child.stderr.on('data', (d: Buffer) => { out += d.toString() })
    const held = new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (d: Buffer) => { out += d.toString(); if (/HELD 4/.test(out)) resolve() })
      child.once('exit', () => reject(Error(`powershell ended early:\n${out}`)))
    })
    child.stdin.end(script)
    await held
    console.log(out.split(/\r?\n/).filter(line => line.startsWith('ACL')).join('\n'))

    let result: { ok: true } | { ok: false; code: string; reason?: string }
    try {
      const conn = await connectLocal({ name, deviceKey: key, onCode: () => undefined, timeoutMs: 3000 })
      result = (await conn.request({ kind: 'health' }, 2000)) === 'pong' ? { ok: true } : { ok: false, code: 'BAD_REPLY' }
      conn.close()
    } catch (e) {
      const err = e as LocalLinkError
      result = { ok: false, code: err.code, reason: err.reason }
    }
    // Desired: a handle that cannot even write a hello never costs the key holder its connection.
    expect(result, JSON.stringify(result)).toEqual({ ok: true })
  })
})
