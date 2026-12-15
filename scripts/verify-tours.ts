// Exercise the production shell with disposable data, including an opaque frame.
import { launchBrowser } from './bench-browser'
import { builtins } from '../apps/control/src/tour-lessons'
import { pluginFrameBridge } from '../apps/control/src/plugin-frame-bridge'
import { parseTour } from '../packages/plugin-kit/src/tours'
import example from '../examples/stock-dashboard/tour.json'
import assert from 'node:assert/strict'
import {rmSync} from 'node:fs'

const stock=parseTour(example,'plugins','stock-dashboard',['stock'])
let language='en'
const server=Bun.serve({port:0,hostname:'127.0.0.1',fetch(req){
  const path=new URL(req.url).pathname
  if(path==='/api/me')return Response.json({id:'test',email:'test@example.org',role:'admin',language,model:{providerID:'test',modelID:'test'}})
  if(path==='/api/tours')return Response.json({tours:[...builtins,stock],progress:{},seen:[],auto:false,team:false})
  if(path.startsWith('/api/desktop'))return Response.json({phase:'running',running:true})
  if(path==='/api/quota')return Response.json({error:'unavailable'},{status:503})
  if(path.startsWith('/api/'))return Response.json([])
  if(/^\/[\w.-]+\.(js|css)$/.test(path))return new Response(Bun.file('apps/web/dist'+path))
  return new Response(Bun.file('apps/web/dist/index.html'))
}})
try{
  for(const [width,height] of [[1280,800],[390,844],[320,568]]){
    const browser=await launchBrowser({width,height,dpr:1})
    const evaluate=browser.evaluate
    language=width<900?'fr':'en'
    const wait=async(expr:string)=>{
      for(let i=0;i<60;i++){
        if(await evaluate(`Boolean(${expr})`))return
        await Bun.sleep(100)
      }
      throw Error(`Timeout ${expr}: ${await evaluate('document.body.innerText.slice(-600)')}`)
    }
    try{
      await browser.send('Page.navigate',{url:new URL('/help',server.url).href})
      await wait(`document.querySelector('.tour-entry')`)
      await evaluate(`document.querySelector('.tour-entry').click()`)
      await wait(`document.querySelector('.tour-panel article')`)
      await evaluate(`document.querySelector('.tour-panel article button').click()`)
      await wait(`document.querySelector('.tour-panel .primary')`)
      await evaluate(`document.querySelector('.tour-choices button:nth-child(2)').click()`)
      for(const path of ['/','/chat','/apps','/automations','/projects','/help']){
        await wait(`location.pathname==='${path}' && document.querySelector('.tour-art') && document.querySelector('.tour-card .primary:enabled')`)
        const bounds=await evaluate(`document.querySelector('.tour-card').getBoundingClientRect().toJSON()`)
        assert(bounds.left>=0&&bounds.right<=width&&bounds.top>=0&&bounds.bottom<=height,JSON.stringify(bounds))
        assert(await evaluate(`Array.from(document.querySelectorAll('.tour-card button')).every(b=>{const r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})`),'Tour controls must be reachable')
        if(path==='/'){
          await evaluate(`document.querySelector('.tour-links button:last-child').click()`)
          await wait(`document.querySelector('.tour-options')`)
          await browser.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
          await wait(`!document.querySelector('.tour-options') && document.querySelector('.tour-card')`)
        }
        console.log(width,path,await evaluate(`document.querySelector('.tour-card h3').innerText`))
        await evaluate(`document.querySelector('.tour-card .primary').click()`)
      }
      await wait(`document.querySelector('.tour-panel article')`)
      await evaluate(`document.querySelector('.tour-panel header button').click()`)
      const html=`${pluginFrameBridge({db:false})}<input id="name-input"><input id="qty-input">`
      await evaluate(`(()=>{const f=document.createElement('iframe');f.dataset.tourFrame='stock-dashboard';f.sandbox='allow-scripts';f.srcdoc=${JSON.stringify(html)};document.querySelector('#ob-main').append(f);history.replaceState(null,'','/stock-dashboard:stock');window.dispatchEvent(new CustomEvent('ob-tour',{detail:{id:'${stock.id}',step:'item',highlight:true}}))})()`)
      await wait(`document.querySelectorAll('.tour-art mask rect').length===3`)
      await evaluate(`document.querySelector('.tour-card header button:last-child').click()`)
      await wait(`!document.querySelector('.tour-art')`)
      console.log(width,'frame alignment and cancellation passed')
    } catch(e){console.log(await evaluate('document.body.innerText.slice(-420)'),browser.takeEvents().filter(e=>e.method==='Runtime.exceptionThrown').map(e=>e.params.exceptionDetails.exception?.description?.slice(0,200)).slice(-3));throw e} finally {
      await Promise.race([browser.send('Browser.close').catch(()=>{}),Bun.sleep(500)])
      browser.close()
      await Promise.race([browser.proc.exited,Bun.sleep(1500)])
      if(browser.proc.exitCode===null)browser.proc.kill('SIGKILL')
      browser.proc.unref()
      rmSync(browser.profile,{recursive:true,force:true,maxRetries:3})
    }
  }
}finally{server.stop(true)}
