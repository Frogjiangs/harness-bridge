import { describe,it,expect } from 'vitest'
import {assertCommand} from '../src/commands.ts'
describe('trusted boundary',()=>{
 it.each([null,[],{}, {kind:'submit',text:'',requestId:'k'}, {kind:'submit',text:'x',requestId:'A',cwd:'bad'},
  {kind:'status',id:'../wrong'},{kind:'route',pick:'official'},{kind:'route',amount:1},
  {kind:'route',pick:'auto',mode:'write'},{kind:'wait',id:'one',timeoutMs:16000},{kind:'list',limit:0},
  {kind:'grant'},{kind:'pair',alias:'other/machine'},{kind:'submit',requestId:'a',text:'x'.repeat(32001)},
  {kind:'events',after:-1,id:'a'},{kind:'connect',key:'hidden'}
 ])('rejects malformed or privileged inputs %#',v=>{expect(()=>assertCommand(v)).toThrow()})
 it('does not mutate known input',()=>{
  for(const c of [{kind:'pair',alias:'harness-bridge'},{kind:'submit',requestId:'fix-1',text:'你好'},{kind:'events',id:'a',after:0,limit:3},{kind:'route',pick:'ollama'}]) {
   const v=Object.freeze({...c});assertCommand(v);expect(v).toEqual(c)
  }
 })
})
