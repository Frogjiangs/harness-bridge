/** Versioned, deliberately small public command surface. Never accepts profiles,
 * executables, arbitrary URLs, environment, workspace paths or a spending grant. */
export type TaskState = 'queued'|'running'|'cancelling'|'completed'|'failed'|'cancelled'|'uncertain'
export type LiveRouteName = string
export type Pick = 'auto'|LiveRouteName
const ROUTE_NAME_RE = /^(?=.*[a-z])[a-z0-9][a-z0-9-]{0,31}$/
const ROUTE_SECRET_RE = /^(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox|akia|eyj)[-_]/i
/** Built-in pay-as-you-go / official balance route IDs that T3 may never pin via bridge_route. */
export const NON_SUBSCRIPTION_ROUTES:ReadonlySet<string>=new Set([
  'deepseek-api','openrouter','opencode-zen','deepinfra','fireworks','together',
  'baseten','dashscope','volcengine','siliconflow','novita','huggingface','vercel-ai-gateway',
])
/** Valid extensible route id (never 'auto', 'official' or a secret-like prefix). */
export function isValidRouteName(value:unknown):value is LiveRouteName {
  return typeof value==='string'&&ROUTE_NAME_RE.test(value)&&value!=='auto'&&value!=='official'&&!ROUTE_SECRET_RE.test(value)
}
/** Valid bridge_route pick: 'auto' or any subscription-eligible route id (never 'official' or built-in pay-as-you-go routes). */
export function isValidPick(value:unknown):value is Pick {
  return value==='auto'||(isValidRouteName(value)&&!NON_SUBSCRIPTION_ROUTES.has(value))
}
/** `event` (default): return on the first change. `terminal`: only on a terminal state or the deadline.
 * `any` (with `ids` only): as soon as one of the named jobs has ended. */
export type WaitUntil = 'event'|'terminal'
/** bridge_submit sessionId: open a new worker session of the bound (main) session. */
export const NEW_SESSION = 'new'
/** Work sessions only. A distinct reserved slot belongs to the owner's main session. */
export const PARALLEL_MAX = 9999
export const WORKER_QUEUE = 256
/** bridge_health `parallel`: whether T3 may run several jobs at once, the current cap, and how many run and wait. */
export type ParallelSummary = {enabled:boolean;max:number;running:number;queued:number;
  /** Disjoint subsets of occupied slots. Neither is additional work. */
  waiting?:number;stopping?:number
  /** The owner lets T3 name the folder of a new work session (`cwd`). */
  folders?:boolean}
/** Longest folder path one submit may name. */
export const CWD_MAX = 1024
/** Fixed reason codes for why an active or queued job is waiting. */
export type WaitReason = 'capacity'|'quota_check'|'rate_limited'|'quota_reset'|'session_busy'|'worker_slot'
/** Whitelisted wait details carried on status and waitAny running items (codes, safe route id, timestamps only). */
export type WaitInfo = {reason:WaitReason;route?:string;since:number;until?:number}
/** One non-terminal job reported in `bridge_wait` `{ids}` replies. */
export type WaitAnyRunning = {id:string;state:string;waiting?:WaitInfo;position?:number;ahead?:number}
/** bridge_wait {ids, until:'any'}: jobs that have ended (with their answers), jobs still going, and ids that could not be read. */
export type WaitAnyReply<T=unknown> = {done:T[];running:WaitAnyRunning[];errors?:{id:string;error:string}[]}
/** Most task ids one bridge_status or bridge_cancel call may name in `ids`. */
export const MAX_BATCH = 32
/** Longest desktop task text, in UTF-16 code units: the DSH session agent's own limit (desktop-agent.ts MAX_TEXT_LENGTH). */
export const DESKTOP_TEXT_MAX = 32_000
/**
 * status and cancel name one job by `id` (the original form, reply and errors unchanged) or
 * 1–MAX_BATCH distinct jobs by `ids`, never both. A batch replies `{items}` in the order of `ids`.
 * `trace` belongs to a single status only.
 */
export type Command =
 | {kind:'submit';requestId:string;text:string;sessionId?:string;
    /** Only with `sessionId:"new"`: the folder that work session works in, instead of the owner's session's. */
    cwd?:string}
 | {kind:'status';id:string;ids?:never;trace?:boolean}
 | {kind:'status';ids:readonly string[];id?:never;trace?:never}
 | {kind:'cancel';id:string;ids?:never}
 | {kind:'cancel';ids:readonly string[];id?:never}
 | {kind:'events';id:string;after?:number;limit?:number}
 | {kind:'wait';id:string;ids?:never;after?:number;timeoutMs?:number;until?:WaitUntil}
 | {kind:'wait';ids:readonly string[];id?:never;after?:never;timeoutMs?:number;until?:'any'}
 | {kind:'list';limit?:number;requestId?:string;open?:boolean;afterId?:string;beforeId?:string}
 | {kind:'route';pick?:Pick;sessionId?:string}
 | {kind:'pair';alias:string}
 | {kind:'connection'|'disconnect'|'health'}
export type Handle = (command:Command)=>Promise<unknown>
/**
 * One entry of a batch reply. Each job is checked on its own: one that does not exist and one
 * outside this connection's scope or session give the same `UNKNOWN_JOB`, and one failed entry
 * never withholds the others.
 */
export type BatchItem<T=unknown> = {id:string;ok:true;value:T}|{id:string;ok:false;error:string}
export type BatchReply<T=unknown> = {items:BatchItem<T>[]}
/** One recorded phase of a job and when it was reached (ms). */
export type TraceStep = {phase:string;at:number}
/**
 * A job's diagnostic timeline: phase names, times and an error code, never task text, answers
 * or reasoning. `gap` marks a timeline known to be incomplete, including one never recorded.
 */
export type JobTrace = {id:string;state:string;steps:TraceStep[];error?:string;gap?:boolean;endpoint?:string}
/** Public endpoint ids only. Never persist a label, provider reference or address. */
export function safeEndpoint(value:unknown):value is string{
  return typeof value==='string'&&/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(value)
    && !/^(sk-|pk-|rk-|gh[pousr]_|github_pat|glpat-|xox|eyJ|AKIA|bearer|token|secret|password)/i.test(value)
}
export const PACKAGE='@personal/harness-bridge'
export const MODEL='flash-1214'
export const PROVIDER='smart-flash'
export const TERMINAL:ReadonlySet<string>=new Set(['completed','failed','cancelled','uncertain'])
