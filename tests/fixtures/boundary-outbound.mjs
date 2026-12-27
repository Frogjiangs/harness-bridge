// Fail and record attempted external I/O even if the bundle catches the error.
// This preload never substitutes the ACP server, persistence, or simulation.
import childProcess from 'node:child_process'
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'

const deny = (operation) => () => {
  const message = `[boundary-outbound] unexpected ${operation}`
  process.stderr.write(`${message}\n`)
  throw new Error(message)
}

childProcess.ChildProcess.prototype.spawn = deny('child process')
for (const method of ['spawnSync', 'execSync', 'execFileSync']) {
  childProcess[method] = deny('child process')
}
net.Socket.prototype.connect = deny('network connection')
net.Server.prototype.listen = deny('network listener')
globalThis.fetch = deny('fetch')
syncBuiltinESMExports()
