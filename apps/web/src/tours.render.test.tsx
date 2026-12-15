import {afterAll,test,expect} from 'bun:test'
import {GlobalRegistrator} from '@happy-dom/global-registrator'
import {builtins} from '../../control/src/tour-lessons'
import {clip,visitPath} from './tour-targets'
import type {Me} from './api'

const own=!GlobalRegistrator.isRegistered
if(own)GlobalRegistrator.register({url:'http://localhost/'})
afterAll(async()=>{if(own)await GlobalRegistrator.unregister()})

test('clip framed highlights and exclude unavailable branches',()=>{
  expect(clip([-50,10,85,25],{x:10,y:30,width:200,height:20})).toEqual({x:10,y:40,width:35,height:10})
  const [one,two,three]=builtins[0].steps
  expect(visitPath([{...one,when:'admin',alternate:three.id},two,three],false,true,true)).toEqual([three])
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
