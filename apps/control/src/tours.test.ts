import {test,expect} from 'bun:test'
import {openDatabase,type User} from '@open-bot/db'
import {handleTours,stats} from './tours'
import {parseTour,type Progress} from '../../../packages/plugin-kit/src/tours'
import stock from '../../../examples/stock-dashboard/tour.json'

test('plugin tour targets stay in declared app tabs or approved host points',()=>{
  const parse=(page:string,target:string)=>parseTour({...stock,steps:[{...stock.steps[1],page,target}]},'plugins','stock',['stock'])
  expect(parse('app:stock/history','#title').steps[0].page).toBe('/stock:stock?obpath=%2Fhistory')
  for(const [page,target] of [['app:other','page'],['/admin','page'],['/chat','#title'],['app:stock/..','page']])expect(()=>parse(page,target)).toThrow()
  expect(()=>parseTour({...stock,steps:[{...stock.steps[2],next:'chat'}]},'personal')).toThrow()
})

test('preferences, claims and progress survive reload for one user only; publication needs admin session',async()=>{
  const db=openDatabase(':memory:')
  const user:User={id:'alice',role:'admin',email:'a@example.org',createdAt:1,disabled:false,passwordHash:'',mustChangePassword:false}
  const other:User={...user,id:'bob',email:'b@example.org',role:'user'}
  db.createUser(user);db.createUser(other)
  const url=new URL('http://localhost/api/tours')
  const call=(who:User,body?:object,agent=false)=>handleTours(new Request(url,body?{method:'POST',body:JSON.stringify(body)}:{}),url,db,who,agent)
  const publication={op:'org',tour:{id:'hello',title:'Team',version:1,steps:[stock.steps[2]]}}
  expect((await call(other,publication)).status).toBe(403)
  expect((await call(user,publication,true)).status).toBe(403)
  expect((await call(user,publication)).ok).toBe(true)
  const key='org.hello@1'
  for(const claimed of [true,false])expect(await (await call(other,{op:'seen',key})).json()).toEqual({claimed})
  const update={op:'progress',key,step:'chat',mode:'guide',status:'paused'}
  expect((await call(other,{...update,step:'unknown'})).status).toBe(400)
  expect((await call(other,update)).ok).toBe(true)
  expect((await call(other,{op:'auto',auto:false})).ok).toBe(true)
  const next=await (await call(other)).json()
  expect(next.auto).toBe(false)
  expect(next.progress[key].step).toBe('chat')
  expect(next.tours.some((x:{group:string})=>x.group==='admin')).toBe(false)
  expect((await (await call(user)).json()).progress).toEqual({})
  expect((await (await call(other,undefined,true)).json()).progress).toBeUndefined()
  db.deleteUser(other.id)
  expect(db.getSetting('tour:bob')).toBeNull()
})

test('anonymous summary omits small cohorts and ignores pauses',()=>{
  const group=(status:Progress['status'])=>Array<Progress>(5).fill({step:'first',mode:'guide',status})
  expect(stats([...group('completed'),...group('paused')])).toBeNull()
  expect(stats([...group('completed'),...group('paused'),...group('ended')])).toEqual({rate:50,exits:{first:5}})
})
