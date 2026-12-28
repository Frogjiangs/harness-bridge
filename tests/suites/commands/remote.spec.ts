/**
 * A05 · the owner's panel vocabulary (client/remote.ts): `extended` is an optional boolean of
 * the pair action only, independent of allowSend; the view may carry `extended`, `remembered`,
 * `host` and per-job `trace`, all optional, and a view without them is accepted exactly as before.
 */
import {describe,expect,it} from 'vitest'
import {parseAction,parseView,type BridgeView,type PanelAction} from '../../../src/client/remote.ts'

const base=():BridgeView=>({sessionId:'alpha',available:true,busy:false,model:'flash-1214',provider:'smart-flash',
  enabled:true,alias:'desk',connected:true,allowSend:false,jobs:[{id:'job-1',state:'running',updatedAt:1}]})

describe('pair action: extended',()=>{
  it('keeps the original pair action exactly when extended is left out',()=>{
    const action={kind:'pair',id:'p1',accept:true,allowSend:false}
    const parsed=parseAction(action)
    expect(parsed).toEqual(action)
    expect(Object.keys(parsed)).toEqual(['kind','id','accept','allowSend'])
    expect(Object.keys(parseAction({...action,extended:undefined}))).toEqual(['kind','id','accept','allowSend'])
  })

  it('carries extended as its own boolean, in every combination with allowSend and accept',()=>{
    for(const accept of [true,false])for(const allowSend of [true,false])for(const extended of [true,false]){
      const action:PanelAction={kind:'pair',id:'p1',accept,allowSend,extended}
      expect(parseAction(action)).toEqual(action)
    }
  })

  it('accepts only a boolean, and nothing that rides along with it',()=>{
    for(const extended of ['true',1,0,null,{},[]]){
      expect(()=>parseAction({kind:'pair',id:'p1',accept:true,allowSend:false,extended}),String(extended))
        .toThrow('boolean extended')
    }
    const parsed=parseAction({kind:'pair',id:'p1',accept:true,allowSend:true,extended:true,remembered:true,ttlMs:9e9})
    expect(parsed).toEqual({kind:'pair',id:'p1',accept:true,allowSend:true,extended:true})
    // Only an own property counts, like every other field of an action.
    const inherited=Object.assign(Object.create({extended:true}),{kind:'pair',id:'p1',accept:true,allowSend:false})
    expect(parseAction(inherited)).toEqual({kind:'pair',id:'p1',accept:true,allowSend:false})
    // No other action takes it.
    expect(parseAction({kind:'read',extended:true})).toEqual({kind:'read'})
    expect(parseAction({kind:'cancel',id:'job-1',extended:true})).toEqual({kind:'cancel',id:'job-1'})
  })
})

describe('view: optional fields',()=>{
  it('returns a view without the new fields as the same object, as before',()=>{
    const view=base()
    expect(parseView(view,'alpha')).toBe(view)
  })

  it('accepts well-formed extended, remembered, host and trace unchanged',()=>{
    const view:BridgeView={...base(),extended:true,remembered:false,
      host:{bridgeVersion:'0.3.0',flashAvailable:false,capabilities:[{id:'bridge.core',available:true,version:'0.3.0'},{id:'smart-flash',available:false}]},
      jobs:[{id:'job-1',state:'running',updatedAt:1,trace:{id:'job-1',state:'running',steps:[{phase:'queued',at:1},{phase:'running',at:5}]}},
        {id:'job-2',state:'failed',updatedAt:2,error:'TURN_FAILED',trace:{id:'job-2',state:'failed',steps:[],error:'TURN_FAILED',gap:true}}]}
    expect(parseView(view,'alpha')).toBe(view)
  })

  it('refuses a malformed extended or remembered flag, like a malformed pairing request',()=>{
    for(const key of ['extended','remembered'])for(const flag of ['yes',1,null]){
      expect(()=>parseView({...base(),[key]:flag},'alpha')).toThrow(`malformed ${key}`)
    }
  })

  it('leaves out a malformed host report or timeline instead of blocking the panel',()=>{
    const good={id:'job-1',state:'running',steps:[{phase:'queued',at:1}]}
    const badHosts=[null,'0.3.0',{bridgeVersion:'0.3.0',flashAvailable:'no',capabilities:[]},
      {bridgeVersion:'0.3.0',flashAvailable:true,capabilities:[{id:'x',available:'yes'}]},
      {bridgeVersion:'0.3.0',flashAvailable:true,capabilities:[{id:'x',available:true,version:3}]},
      {bridgeVersion:'0.3.0',flashAvailable:true}]
    for(const host of badHosts){
      const parsed=parseView({...base(),host},'alpha')
      expect(parsed,JSON.stringify(host)).not.toHaveProperty('host')
      expect(parsed.jobs).toEqual(base().jobs)
    }
    const badTraces=[{...good,id:'job-9'},{...good,steps:[{phase:'queued',at:'1'}]},{...good,steps:'queued'},
      {...good,state:3},{...good,gap:'yes'},{...good,error:7},{...good,steps:[{phase:'queued',at:Number.NaN}]},'trace']
    for(const trace of badTraces){
      const view={...base(),jobs:[{id:'job-1',state:'running',updatedAt:1,trace},{id:'job-2',state:'running',updatedAt:2,trace:{...good,id:'job-2'}}]}
      const parsed=parseView(view,'alpha')
      expect(parsed.jobs[0],JSON.stringify(trace)).toEqual({id:'job-1',state:'running',updatedAt:1})
      expect(parsed.jobs[1]).toEqual(view.jobs[1])
      expect(parsed.connected).toBe(true)
    }
  })

  it('still refuses what it refused before',()=>{
    const view={...base(),extended:true,host:{bridgeVersion:'1',flashAvailable:true,capabilities:[]}}
    expect(()=>parseView(view,'beta')).toThrow('another session')
    expect(()=>parseView({...view,jobs:undefined},'alpha')).toThrow('job list')
    expect(()=>parseView({...view,allowSend:'yes'},'alpha')).toThrow('allowSend')
    expect(()=>parseView({...view,pending:{id:'p1'}},'alpha')).toThrow('pairing request')
  })
})
