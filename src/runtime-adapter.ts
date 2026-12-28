import type { WaitingForUserKind } from './protocol.ts'

/** The journal and execution hosts wait the same time for cancellation acknowledgement. */
export const DEFAULT_CANCEL_MS = 4000

export type Readiness =
  | { ok: false; code: string }
  | { ok: true; mode: 'read-only' | 'workspace-write'; billing: 'local' | 'subscription'; rootId: string; busy: boolean }

/** Created by the scheduler from the journal and the local binding. Never a command parameter. */
export interface TrustedRunContext {
  readonly jobId: string
  readonly grantId?: string
  readonly generation?: number
  readonly scope?: string
  readonly edgeId?: string
  readonly hop?: number
  readonly deadline?: number
  readonly traceRef?: string
}

/** Read-only blocking user prompt state for one active session (enum + optional no-live-client flag; never prompt text). */
export type PendingUserWait = {
  readonly kind: WaitingForUserKind
  /** `true` only when DSH confirms no live client window is connected to answer the prompt. */
  readonly noClient?: true
}

export type Backend = {
  /** `job` only names a new work session; it is never journaled. */
  acquire(sessionId?:string,job?:{text:string;cwd?:string},signal?:AbortSignal):Promise<string>
  busy?(sessionId:string):boolean
  /** 0.4.108: read-only check for a blocking user prompt (approval/question/other) on this session or its subagent tree. */
  waitingForUser?(sessionId:string):WaitingForUserKind|PendingUserWait|undefined
  /** `allowed` (0.2.21): whether the job's own submitting grant still permits it, asked before each step. */
  run(sessionId:string,text:string,signal:AbortSignal,emit:(type:string,data:unknown,progress?:boolean)=>void,allowed?:(()=>boolean)&{by?:string},context?:TrustedRunContext):Promise<{stopReason:string;text:string;code?:string;sent?:boolean}>
  release?(sessionId:string,signal?:AbortSignal):Promise<void>
  /** 0.2.20: last look after acquire, before the turn starts. A code (e.g. OWNER_JOINED) ends the job
   * `cancelled` with that code: nothing was sent. */
  preflight?(sessionId:string):Promise<string|undefined>
}

/** One execution host per binding. A cancellation request alone does not prove the turn stopped. */
export interface RuntimeAdapter extends Backend {
  inspect(sessionId: string): Readiness
  preflight(sessionId: string): Promise<string | undefined>
  stopOwned(jobId: string, timeoutMs?: number): Promise<'stopped' | 'unknown'>
  dispose(): Promise<void>
}
