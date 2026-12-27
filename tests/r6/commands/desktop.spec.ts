/**
 * A05 · batches through the desktop host as wired today: DesktopClient → local link → the
 * pairing host of desktop.ts (owner pairing, permission, bound session) → jobs() → Runner.
 * In-process DSH fixture (temp DSH_HOME, fetch blocked). Records are seeded straight into the
 * journal, so no turn runs and nothing reaches even the simulated model.
 */
import {describe,expect,it} from 'vitest'
import {JobStore} from '../../../src/store.ts'
import {installDesktop} from '../../../src/desktop.ts'
import {DesktopClient} from '../../../src/desktop-client.ts'
import {request,parseView,type PanelAction} from '../../../src/client/remote.ts'
import {createDesktopFixture} from '../../desktop-fixture.ts'
import type {Item} from './kit.ts'

describe('desktop pairing host',()=>{
  it('serves batch status and cancel to its paired client, bound session only, per permission',async()=>{
    const db=new JobStore(':memory:')
    const client=new DesktopClient()
    const fixture=await createDesktopFixture(async(host,studio)=>{
      await host.plugin({inject:['llm','agents','typert','typertGateway','connection','sessions'],apply(ctx){installDesktop(ctx,studio,db)}})
    })
    try{
      const panel=async(action:PanelAction={kind:'read'})=>parseView(await request(fixture.client,fixture.sessionId,action),fixture.sessionId)
      const {alias}=await panel({kind:'enable',alias:'a05-'+crypto.randomUUID().slice(0,8)})
      const pair=async(allowSend:boolean)=>{
        const offer=await client.handle({kind:'pair',alias}) as {code:string}
        await expect.poll(async()=>(await panel()).pending?.code).toBe(offer.code)
        const pending=(await panel()).pending!
        await panel({kind:'pair',id:pending.id,accept:true,allowSend})
        await expect.poll(async()=>(await client.handle({kind:'connection'}) as {paired:boolean}).paired).toBe(true)
      }
      const scope='desktop:'+fixture.sessionId
      const mine=db.create(scope,'a05-mine','fixture').job.id
      const ended=db.create(scope,'a05-ended','fixture').job.id
      db.transition(scope,ended,['queued'],'cancelled')
      const foreign=db.create('desktop:another-session','a05-foreign','fixture').job.id

      await pair(false)
      const status=await client.handle({kind:'status',ids:[mine,foreign,'no-such-job',ended]}) as {items:Item[]}
      expect(status.items.map(item=>[item.id,item.ok?item.value!.state:item.error])).toEqual([
        [mine,'queued'],[foreign,'UNKNOWN_JOB'],['no-such-job','UNKNOWN_JOB'],[ended,'cancelled']])
      expect(status.items[1]).toEqual({id:foreign,ok:false,error:'UNKNOWN_JOB'})
      expect(status.items[0]!.value).toEqual(await client.handle({kind:'status',id:mine}))
      await expect(client.handle({kind:'cancel',ids:[mine]})).rejects.toMatchObject({message:'READ_ONLY'})
      await expect(client.handle({kind:'status',ids:[mine,mine]})).rejects.toMatchObject({message:'BAD_COMMAND',code:'BATCH_DUPLICATE'})
      expect(db.get(scope,mine)?.state).toBe('queued')

      await panel({kind:'disconnect'})
      await pair(true)
      const cancel=await client.handle({kind:'cancel',ids:[ended,foreign]}) as {items:Item[]}
      expect(cancel.items.map(item=>item.ok?item.value!.state:item.error)).toEqual(['cancelled','UNKNOWN_JOB'])
      expect(db.get('desktop:another-session',foreign)?.state).toBe('queued')
    }finally{client.close();await fixture.close();db.close()}
  })
})
