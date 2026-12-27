import { setTimeout } from 'node:timers/promises'
import { serveMcp } from '../../src/mcp.ts'
import type { Command, Handle } from '../../src/protocol.ts'

const calls: Command['kind'][] = []
let releaseWait: ((outcome: 'cancelled' | 'closed') => void) | undefined

const handle: Handle = async command => {
  calls.push(command.kind)
  if (command.kind === 'submit') {
    if (command.requestId === 'fixture-handler-error') throw new Error(`fake-key; ${command.text}`)
    const { text, ...args } = command
    return { command: args, textLength: text.length, preservedWhitespace: text.startsWith(' ') && text.endsWith('\n') }
  }
  if (command.kind === 'wait' && command.id === 'blocking-task') {
    const pending = Promise.withResolvers<'cancelled' | 'closed'>()
    releaseWait = pending.resolve
    process.stderr.write('fixture:waiting\n')
    try {
      return { command, outcome: await pending.promise }
    } finally {
      releaseWait = undefined
    }
  }
  if (command.kind === 'status' && command.id === 'blocking-task') return { command, waiting: !!releaseWait }
  if (command.kind === 'cancel' && command.id === 'blocking-task') releaseWait?.('cancelled')
  if (command.kind === 'health') return { command, calls: [...calls] }
  if (command.kind === 'disconnect') return undefined
  return { command }
}

await serveMcp(handle, async () => {
  releaseWait?.('closed')
  await setTimeout(20)
  process.stderr.write('fixture:closed\n')
})
process.stderr.write('fixture:returned\n')
