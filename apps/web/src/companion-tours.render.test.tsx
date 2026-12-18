import {afterAll,expect,test} from 'bun:test'
import {GlobalRegistrator} from '@happy-dom/global-registrator'
import {builtins} from '../../control/src/tour-lessons'
import {tourCatalog} from '../../control/src/tour-catalog'
import type {Tour} from '../../../packages/plugin-kit/src/tours'
import type {Me} from './api'

const own=!GlobalRegistrator.isRegistered
if(own)GlobalRegistrator.register({url:'http://localhost/'})
afterAll(async()=>{if(own)await GlobalRegistrator.unregister()})

const id='personal.draft'
const draft:Tour={id,group:'personal',version:1,title:'Chat',steps:[
  {id:'intro',title:'Introduction',description:'First',page:'/chat',target:'chat.write'},
  {id:'admin',title:'Admin only',description:'Hidden',page:'/admin',when:'admin'},
  {id:'write',title:'Draft',description:'Enter **something**',page:'/chat',target:'chat.write',advance:'input'},
  {id:'response',title:'Wait for a reply',description:'Wait',page:'/chat',target:'chat.write',advance:'event'},
  {id:'review',title:'Review',description:'Read the reply',page:'/chat',target:'chat.write'},
]}

async function mount(){
  const {act}=await import('react')
  const {createRoot}=await import('react-dom/client')
  const {Tours}=await import('./Tours')
  const {tourTool}=await import('./companion-tours')
  const globals=globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT?:boolean}
  const before=globals.IS_REACT_ACT_ENVIRONMENT,original=globalThis.fetch,url=location.href
  globals.IS_REACT_ACT_ENVIRONMENT=true
  const host=document.createElement('div'),field=document.createElement('textarea')
  field.dataset.obTour='chat.write'
  field.getBoundingClientRect=()=>new DOMRect(10,10,100,30)
  field.getClientRects=()=>[field.getBoundingClientRect()] as unknown as DOMRectList
  document.body.append(host,field)
  const root=createRoot(host),events:{type:string;stepId:string;tourId:string}[]=[],routes:string[]=[]
  const listen=(e:Event)=>events.push((e as CustomEvent).detail)
  window.addEventListener('ob-companion-tour',listen)
  const catalog={auto:false,tours:[] as Tour[],seen:[],team:false,progress:{}}
  const targets=tourCatalog({admin:false,team:false,locked:false},[])
  globalThis.fetch=(async(path,init)=>{
    if(init?.body)return Response.json({})
    const params=new URL(String(path),location.href).searchParams
    if(params.has('ui'))return Response.json(targets.query(params.get('ui')!,params.get('q')!))
    return Response.json(catalog)
  }) as typeof fetch
  const go=(path:string)=>{
    routes.push(path)
    if(path==='/desktop')return false
    history.replaceState(null,'',path);return true
  }
  history.replaceState(null,'','/chat?thread=ses_private#secret')
  const me={language:'en',id:'test',role:'user'} as Me
  await act(async()=>root.render(<Tours me={me} path="/chat" plugins={[]} go={go}/>))
  catalog.tours.push(draft) // created by chat after the dashboard has loaded
  const signal=new AbortController().signal
  async function call(name:string,args:Record<string,unknown>={}){
    let value:unknown
    await act(async()=>{value=await tourTool(name,args,signal)})
    return value
  }
  async function close(){
    await act(async()=>root.unmount())
    window.removeEventListener('ob-companion-tour',listen)
    host.remove();field.remove();history.replaceState(null,'',url)
    globalThis.fetch=original;globals.IS_REACT_ACT_ENVIRONMENT=before
  }
  return {act,field,events,routes,catalog,call,close,tourTool,signal}
}

test('voice context is redacted, navigation is exact and guarded, search uses catalog IDs for highlights',async()=>{
  const {field,routes,call,close,events}=await mount()
  try{
    field.value='secret'
    const context=await call('dashboard_context')
    expect(context).toMatchObject({page:'/chat',targets:['chat.write']})
    expect(JSON.stringify(context)).not.toMatch(/secret|ses_private/)
    for(const path of ['//remote','/chat?thread=ses_other','/apps#x','/admin','/admin?tab=team','/../chat','/api/logout','/sample:tab'])
      expect(await call('dashboard_navigate',{path})).toMatchObject({ok:false})
    expect(routes).toEqual([])
    expect(await call('dashboard_navigate',{path:'/desktop'})).toMatchObject({ok:false})
    expect(await call('dashboard_navigate',{path:'/help'})).toMatchObject({ok:true})
    expect(await call('tour_search',{query:'draft'})).toMatchObject({targets:[{id:'chat.write'}],tours:[{id,steps:[{id:'write'}]}]})
    expect(await call('dashboard_highlight',{target:'[name=secret]'})).toMatchObject({ok:false})
    expect(await call('dashboard_highlight',{target:'chat.write'})).toMatchObject({ok:true,tourId:'target.chat.write'})
    expect(routes.at(-1)).toBe('/chat')
    expect(events.map(e=>e.type)).toEqual(['tour.started','tour.step.visible'])
    await call('tour_stop')
    expect(events.at(-1)?.type).toBe('tour.stopped')
  }finally{await close()}
})

test('fresh personal tour respects branch, pause, input and originating thread; only confirmed steps complete',async()=>{
  const {field,call,act,events,close}=await mount()
  try{
    await act(()=>{window.dispatchEvent(new CustomEvent('ob-companion-live',{detail:true}))})
    expect(await call('tour_start',{id,step:'admin'})).toMatchObject({ok:false})
    expect(events).toEqual([])
    expect(await call('tour_start',{id,step:'write'})).toMatchObject({ok:true,stepId:'write'})
    expect(document.querySelector<HTMLButtonElement>('.tour-sound')?.disabled).toBe(true)
    expect(events.at(-1)).toMatchObject({type:'tour.step.visible',description:'Enter something'})
    expect(await call('tour_next')).toMatchObject({ok:false})
    await act(()=>{field.value='secret';field.dispatchEvent(new Event('input',{bubbles:true}))})
    await call('tour_pause')
    expect(await call('tour_next')).toMatchObject({ok:false})
    await call('tour_resume')
    await call('tour_next')
    expect(events.at(-1)).toMatchObject({type:'tour.step.visible',stepId:'response'})
    await call('tour_previous')
    expect(events.at(-1)?.stepId).toBe('write')
    await call('tour_next')
    expect(await call('tour_next')).toMatchObject({ok:false})
    async function idle(detail:string){
      await act(async()=>{window.dispatchEvent(new CustomEvent('ob-tour-idle',{detail}));await Bun.sleep(130)})
    }
    await idle('ses_other')
    expect(events.at(-1)?.stepId).toBe('response')
    await idle('ses_private')
    expect(events.filter(e=>e.type==='tour.step.completed').map(e=>e.stepId)).toEqual(['write','write','response'])
    await call('tour_next')
    expect(events.at(-1)).toMatchObject({type:'tour.completed',stepId:'review'})
    expect(JSON.stringify(events)).not.toMatch(/secret|ses_private/)
  }finally{await close()}
})

test('late catalog replies cannot replace a newer run, reopen a stopped tour or survive abort',async()=>{
  const {events,call,tourTool,signal,catalog,close}=await mount()
  const fetcher=globalThis.fetch
  function delay(signal:AbortSignal){
    const deferred=Promise.withResolvers<Response>()
    globalThis.fetch=(()=>deferred.promise) as unknown as typeof fetch
    const pending=tourTool('tour_start',{id,step:'write'},signal)
    globalThis.fetch=fetcher
    return ()=>{deferred.resolve(Response.json(catalog));return pending}
  }
  try{
    const old=delay(signal)
    await call('tour_start',{id,step:'review'})
    expect(await old()).toMatchObject({ok:false})
    await call('tour_stop')
    const stopped=delay(signal)
    await call('tour_stop')
    expect(await stopped()).toMatchObject({ok:false})
    const controller=new AbortController(),aborted=delay(controller.signal)
    controller.abort()
    expect(await aborted()).toMatchObject({ok:false})
    expect(events.map(e=>e.stepId)).toEqual(['review','review','review'])
    expect(document.querySelector('.tour-card')).toBeNull()
  }finally{await close()}
})

test('leaving the voice demo only ends the showcase; missing targets and skips never confirm an action',async()=>{
  const {field,catalog,call,act,events,close}=await mount()
  const now=Date.now
  try{
    const demo=builtins.find(t=>t.id==='openbot.floating-voice')!
    catalog.tours.push(demo)
    await call('tour_start',{id:demo.id})
    const leave=()=>act(()=>{window.dispatchEvent(new Event('ob-companion-leave-demo'))})
    await leave()
    expect(events.at(-1)).toMatchObject({type:'tour.stopped',tourId:demo.id})
    field.remove();events.length=0
    await call('tour_start',{id,step:'write'})
    await leave()
    expect(events.map(e=>e.type)).toEqual(['tour.started'])
    Date.now=()=>now()+4000
    await act(async()=>{await Bun.sleep(150)})
    expect(events.at(-1)?.type).toBe('tour.target.missing')
    await act(()=>document.querySelector<HTMLButtonElement>('.tour-skip')!.click())
    expect(events.some(e=>e.type==='tour.step.completed')).toBe(false)
  }finally{Date.now=now;await close()}
})

test('open native dialog owns Escape without aborting an active tour or closing the tour library',async()=>{
  const {call,act,events,close}=await mount()
  const dialog=document.createElement('dialog')
  dialog.setAttribute('open','')
  document.body.append(dialog)
  try{
    await call('tour_start',{id,step:'intro'})
    expect(document.querySelector('.tour-card')).not.toBeNull()
    await act(()=>{window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))})
    expect(document.querySelector('.tour-card')).not.toBeNull()
    expect(events.some(e=>e.type==='tour.stopped')).toBe(false)
    await call('tour_stop')
    await act(async()=>{window.dispatchEvent(new Event('ob-tour'));await Bun.sleep(20)})
    expect(document.querySelector('.tour-panel')).not.toBeNull()
    await act(()=>{window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))})
    expect(document.querySelector('.tour-panel')).not.toBeNull()
  }finally{dialog.remove();await close()}
})

test('live voice prevents dashboard_highlight from auto-dismissing even when live flips true after start',async()=>{
  const {call,act,close}=await mount()
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = []
  const origSet = globalThis.setTimeout
  const origClear = globalThis.clearTimeout
  try{
    await call('dashboard_highlight',{target:'chat.write'})
    // Track highlight auto-dismiss timer scheduling when ob-companion-live flips true.
    ;(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) => {
      const entry = { fn, ms: Number(ms ?? 0), cleared: false }
      if (entry.ms >= 7000) timers.push(entry)
      return origSet(fn, ms)
    }) as typeof setTimeout
    ;(globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      return origClear(id)
    }) as typeof clearTimeout
    await act(()=>{window.dispatchEvent(new CustomEvent('ob-companion-live',{detail:true}))})
    expect(timers).toHaveLength(0)
    expect(document.querySelector('.tour-card')).not.toBeNull()
  }finally{
    globalThis.setTimeout = origSet
    globalThis.clearTimeout = origClear
    await close()
  }
})

test('voice companion permits ready stack cross-plugin tours and hides stack tours with missingPlugins',async()=>{
  const readyStack:Tour={
    id:'stack.desk.workflow',
    group:'stack',
    stack:'desk',
    version:1,
    title:'Market Desk Workflow',
    steps:[{id:'s1',page:'/stock-desk:board',target:'ticker.add',title:'Add',description:'Add a symbol.'}],
  }
  const brokenStack:Tour={
    id:'stack.broken.workflow',
    group:'stack',
    stack:'broken',
    missingPlugins:['stock-desk'],
    version:1,
    title:'Broken Workflow',
    steps:[{id:'s1',page:'/stock-desk:board',title:'Add',description:'Add a symbol.'}],
  }
  const {catalog,call,close}=await mount()
  catalog.tours.push(readyStack,brokenStack)
  try{
    const found=await call('tour_search',{query:'Workflow'}) as {tours:{id:string}[]}
    expect(found.tours.map(l=>l.id)).toEqual(['stack.desk.workflow'])
  }finally{
    await close()
  }
})
