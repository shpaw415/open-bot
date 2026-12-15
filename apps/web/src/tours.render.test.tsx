import {afterAll,test,expect} from 'bun:test'
import {GlobalRegistrator} from '@happy-dom/global-registrator'
import {builtins} from '../../control/src/tour-lessons'
import {clip,visitPath,resumeIndex,watchTargets} from './tour-targets'
import type {Me} from './api'

const own=!GlobalRegistrator.isRegistered
if(own)GlobalRegistrator.register({url:'http://localhost/'})
afterAll(async()=>{if(own)await GlobalRegistrator.unregister()})

test('clip framed highlights and exclude unavailable branches',()=>{
  expect(clip([-50,10,85,25],{x:10,y:30,width:200,height:20})).toEqual({x:10,y:40,width:35,height:10})
  const [one,two,three]=builtins[0].steps
  expect(visitPath([{...one,when:'admin',alternate:three.id},two,three],false,true,true)).toEqual([three])
  expect(resumeIndex([one,two,three],[one,three],two.id)).toBe(1)
  expect(resumeIndex([one,two,three],[one,two],three.id)).toBe(1)
})

test('practice validates every field without advancing mid-entry or during composition',async()=>{
  const inputs=['first','second'].map(key=>{
    const el=document.createElement('input');el.dataset.obTour=key
    el.getClientRects=()=>[el.getBoundingClientRect()] as unknown as DOMRectList
    document.body.append(el);return el
  })
  let valid=false,advanced=false
  const stop=watchTargets({...builtins[0].steps[0],page:location.pathname,target:'first',targets:['second'],advance:'input'},undefined,'guide',()=>{},()=>{advanced=true},()=>{},v=>{valid=v})
  try{
    inputs[0].value='a';inputs[0].dispatchEvent(new Event('input',{bubbles:true}))
    expect(valid).toBe(false)
    inputs[1].value='b';inputs[1].dispatchEvent(new Event('compositionstart',{bubbles:true}))
    expect(valid).toBe(false)
    inputs[1].dispatchEvent(new Event('compositionend',{bubbles:true}))
    expect(valid).toBe(true)
    inputs[0].value=' ';inputs[0].dispatchEvent(new Event('input',{bubbles:true}))
    expect(valid).toBe(false);expect(advanced).toBe(false)
  }finally{stop();inputs.forEach(i=>i.remove())}
})

test('resume the saved step in French, pause for help and cancel without sending a follow-up',async()=>{
  const {act}=await import('react')
  const {createRoot}=await import('react-dom/client')
  const {Tours}=await import('./Tours')
  const globals=globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT?:boolean}
  const previous=globals.IS_REACT_ACT_ENVIRONMENT,original=globalThis.fetch,originalURL=location.href
  globals.IS_REACT_ACT_ENVIRONMENT=true
  const host=document.createElement('div');document.body.append(host)
  const root=createRoot(host),requests:string[]=[],states:string[]=[]
  const me={language:'fr',id:'test',role:'user'} as Me
  const go=(path:string)=>history.replaceState(null,'',path)
  globalThis.fetch=(async(url:RequestInfo|URL,init?:RequestInit)=>{
    requests.push(String(url))
    if(init?.body){states.push(JSON.parse(String(init.body)).status);return Response.json({})}
    return Response.json({tours:[builtins[0]],auto:false,seen:[],team:false,progress:{'openbot.discover@1':{step:'schedule',mode:'guide',status:'paused'}}})
  }) as typeof fetch
  const click=async(label:string)=>{
    const button=Array.from(document.querySelectorAll<HTMLButtonElement>('.ob-tour button')).find(b=>b.textContent===label||b.getAttribute('aria-label')===label)
    expect(button).toBeDefined()
    await act(async()=>button!.click())
  }
  try{
    go('/help')
    await act(async()=>root.render(<Tours me={me} path="/help" plugins={[]} go={go}/>))
    await act(async()=>{window.dispatchEvent(new Event('ob-tour'))})
    await click('Reprendre')
    expect(location.pathname).toBe('/automations')
    expect(document.querySelector('.tour-card h3')?.textContent).toBe('Recevez un rappel chaque semaine')
    await click('Demander à Laya');await click('Reprendre');await click('Terminer la visite')
    expect(location.pathname).toBe('/help')
    expect(states).toEqual(['running','paused','running','ended'])
    expect(requests.every(s=>s.endsWith('/api/tours'))).toBe(true)
    expect(document.querySelector('.tour-card')).toBeNull()
  }finally{
    await act(async()=>root.unmount());host.remove();go(originalURL);globalThis.fetch=original;globals.IS_REACT_ACT_ENVIRONMENT=previous
  }
})
