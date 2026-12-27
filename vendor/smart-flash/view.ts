import type { Intent, Meter, Mode, Route, SimScenario } from './contracts.ts'
import type { ModeRule,ProjectPreferences } from './preferences-store.ts'

export const names = { go: 'OpenCode Go', ollama:'Ollama Cloud', official:'DeepSeek 官方' } satisfies Record<Route, string>
export const fixtures = {
  normal: '订阅正常', busy: 'Go 并发满', quota: 'Go 周额用尽', refusal: '首包前 429',
  interrupted: '输出后断流', stale: '用量过期', drift: '快照改版', offline: '订阅双故障',
} satisfies Record<SimScenario, string>
export const modes = {
  balanced:'订阅优先', stable:'稳定优先', speed:'尽快完成', share:'均衡消耗', fixed:'本任务固定'
} satisfies Record<Mode, string>
export type AttemptView = {
  id:string; step:string; route:Route; at:number; reason:string
  state:'pending'|'ok'|'refused'|'unknown'|'cancelled'|'unsent'
  input:number; hit:number; output:number; listMicro:number; elapsed:number
}
export type BudgetView = {active:boolean;cap:number;settled:number;held:number;unknown:number;available:number}
export type View = {
  taskId:string; rev:number; intent:Intent; serial?:boolean; active?:Route
  scenario:SimScenario; at:number; message:string; budget:BudgetView; requestOfficial:boolean
  meters:Record<Route,Meter>; log:AttemptView[]; share:number; allowed:Route[]
  running:boolean; proposal:string
  project?:ProjectPreferences
  lanes?:{route:Route;inFlight:number;limit:number;state:string}[]
}
export type Action =
  | {kind:'read'|'reset'|'run'|'revoke'|'dismiss'}
  | {kind:'mode';value:Mode}
  | {kind:'serial';value:boolean|null}
  | {kind:'pick';value:Route|'auto'}
  | {kind:'grant';cny:number}
  | {kind:'scenario';value:SimScenario}
  | {kind:'hour';hour:number}
  | {kind:'share';value:number}
  | {kind:'allowed';routes:Route[]}
  | {kind:'saveProject';revision:number;slots:Record<Route,number>;rules:ModeRule[]}
export type Command = Action & { taskId?:string;rev?:number;commandId?:string }
export type Channel = (c:Command)=>Promise<View>
export function money(cny:number){return '¥'+cny.toFixed(4).replace(/(\.\d\d)0{1,2}$/,'$1')}
