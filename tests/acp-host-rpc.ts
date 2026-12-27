/** Minimal JSON-RPC peer for exercising the ACP host in tests. Not the product client. */

import type { AnyMessage, Stream } from '@agentclientprotocol/sdk'

type Json = Record<string, unknown>
export interface RpcError { code: number; message: string; data?: unknown }
export class RpcFailure extends Error {
  constructor(readonly error: RpcError) { super(`${error.code}: ${error.message}`) }
}

/** Client and agent ends of an in-memory object transport. */
export function memoryTransport(): { client: Stream; agent: Stream } {
  const toAgent = new TransformStream<AnyMessage, AnyMessage>()
  const toClient = new TransformStream<AnyMessage, AnyMessage>()
  return {
    agent: { readable: toAgent.readable, writable: toClient.writable },
    client: { readable: toClient.readable, writable: toAgent.writable },
  }
}

export class RpcPeer {
  private nextId = 1
  private readonly pending = new Map<number, PromiseWithResolvers<unknown>>()
  private readonly writer: WritableStreamDefaultWriter<AnyMessage>
  readonly updates: Json[] = []
  readonly received: Json[] = []
  readonly done: Promise<void>

  constructor(side: Stream) {
    this.writer = side.writable.getWriter()
    this.done = this.pump(side.readable)
  }

  private async pump(readable: ReadableStream<AnyMessage>): Promise<void> {
    try {
      for await (const raw of readable) {
        const message = raw as unknown as Json
        this.received.push(message)
        if (typeof message.method === 'string') {
          if (message.method === 'session/update') this.updates.push(message.params as Json)
          else if ('id' in message) {
            // Agent-initiated request (e.g. permission): this test peer never grants anything.
            await this.writer.write({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'cancelled' } } } as AnyMessage)
          }
          continue
        }
        const waiter = this.pending.get(message.id as number)
        if (waiter === undefined) continue
        this.pending.delete(message.id as number)
        if (message.error !== undefined) waiter.reject(new RpcFailure(message.error as RpcError))
        else waiter.resolve(message.result)
      }
    } finally {
      for (const waiter of this.pending.values()) waiter.reject(new Error('transport closed'))
      this.pending.clear()
    }
  }

  request<T = Json>(method: string, params: unknown = {}): Promise<T> {
    const id = this.nextId++
    const waiter = Promise.withResolvers<unknown>()
    this.pending.set(id, waiter)
    void this.writer.write({ jsonrpc: '2.0', id, method, params } as AnyMessage).catch(waiter.reject)
    return waiter.promise as Promise<T>
  }

  notify(method: string, params: unknown = {}): Promise<void> {
    return this.writer.write({ jsonrpc: '2.0', method, params } as AnyMessage)
  }

  /** Concatenated agent text chunks for one session. */
  text(sessionId: string): string {
    return this.updates
      .filter(update => update.sessionId === sessionId)
      .map(update => update.update as Json)
      .filter(update => update.sessionUpdate === 'agent_message_chunk')
      .map(update => (update.content as Json).text)
      .filter((text): text is string => typeof text === 'string')
      .join('')
  }

  async close(): Promise<void> {
    await this.writer.close().catch(() => undefined)
  }
}
