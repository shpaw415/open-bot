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
let jobWrites=0
const server=Bun.serve({port:0,hostname:'127.0.0.1',fetch(req){
  const path=new URL(req.url).pathname
  // CronResults claims notifications on shell startup, independently of the lesson.
  if(path.startsWith('/api/cron')&&path!=='/api/cron/notices/claim'&&req.method!=='GET')jobWrites++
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
    const shot=async(state:string,delay=300)=>{
      const dir=process.env.TOUR_SHOTS
      if(!dir)return
      await Bun.sleep(delay)
      const {result}=await browser.send('Page.captureScreenshot',{format:'png'})
      assert(result?.data)
      await Bun.write(`${dir}/${width}-${state}.png`,Buffer.from(result.data,'base64'))
    }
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
      await shot('library')
      if(process.env.TOUR_SHOTS){
        await evaluate(`document.querySelector('.tour-panel input[type=search]').focus()`)
        await browser.send('Input.insertText',{text:language==='fr'?'lundi':'Monday'})
        await wait(`document.querySelector('.tour-hit')`)
        await shot('search')
        await evaluate(`document.querySelector('.tour-panel input[type=search]').select()`)
        await browser.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8})
        await wait(`!document.querySelector('.tour-hit')`)
      }
      await evaluate(`document.querySelector('.tour-panel article button').click()`)
      await wait(`document.querySelector('.tour-panel .primary')`)
      await shot('choices')
      await evaluate(`document.querySelector('.tour-choices button:nth-child(2)').click()`)
      for(const path of ['/','/chat','/apps','/automations','/projects','/help']){
        await wait(`location.pathname==='${path}' && document.querySelector('.tour-art') && document.querySelector('.tour-card .primary:enabled')`)
        const bounds=await evaluate(`document.querySelector('.tour-card').getBoundingClientRect().toJSON()`)
        if(path==='/'||path==='/chat')await shot(path==='/'?'home':'chat',650)
        assert(bounds.left>=0&&bounds.right<=width&&bounds.top>=0&&bounds.bottom<=height,JSON.stringify(bounds))
        assert(await evaluate(`Array.from(document.querySelectorAll('.tour-card button')).every(b=>{const r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})`),'Tour controls must be reachable')
        if(path==='/'){
          await evaluate(`document.querySelector('.tour-links button:last-child').click()`)
          await wait(`document.querySelector('.tour-options')`)
          await shot('steps')
          await browser.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
          await wait(`!document.querySelector('.tour-options') && document.querySelector('.tour-card')`)
        }
        console.log(width,path,await evaluate(`document.querySelector('.tour-card h3').innerText`))
        await evaluate(`document.querySelector('.tour-card .primary').click()`)
      }
      await wait(`document.querySelector('.tour-panel article')`)
      await evaluate(`document.querySelector('.tour-panel header button').click()`)
      const launch=async(id:string,choice:number)=>{
        await evaluate(`window.dispatchEvent(new CustomEvent('ob-tour',{detail:{id:'openbot.${id}'}}))`)
        await wait(`document.querySelector('.tour-choices')`)
        await evaluate(`document.querySelector('.tour-choices button:nth-child(${choice})').click()`)
        await wait(`document.querySelector('.tour-art')`)
      }
      const end=async()=>{
        await evaluate(`document.querySelector('.tour-card header button:last-child').click()`)
        await wait(`!document.querySelector('.tour-card')`)
      }
      await launch('automation',1)
      for(let i=0;i<9;i++){
        await browser.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9,modifiers:i===8?8:0})
        assert(await evaluate(`document.activeElement.closest('.tour-card')!==null`),'Tab escaped the demo')
      }
      for(const id of ['name','task','when','create']){
        await evaluate(`document.querySelector('.tour-card .primary').click()`)
        await wait(`document.querySelector('[data-ob-tour="preview.${id}"] .tour-typing') && document.querySelector('.tour-art')`)
        assert(await evaluate(`!document.querySelector('[data-ob-tour="job.form"]') && !location.search.includes('job=new')`))
        if(width<740)await wait(`document.querySelector('[data-ob-tour="preview.${id}"]').getBoundingClientRect().bottom <= document.querySelector('.tour-card').getBoundingClientRect().top`)
        if(id==='create')await shot('demo',2450)
      }
      await evaluate(`document.querySelector('.tour-card .primary').click()`)
      await wait(`document.querySelector('.tour-example .tour-result')`)
      await end()
      assert.equal(jobWrites,0)
      assert(await evaluate(`!document.querySelector('.tour-simulation,.tour-shield,.tour-example')`))
      await launch('discover',3)
      await shot('explore',650)
      await evaluate(`document.querySelector('.tour-links button:last-child').click()`)
      await wait(`document.querySelector('.tour-options')`)
      await evaluate(`document.querySelectorAll('.tour-options button')[5].click()`)
      await wait(`location.pathname==='/projects' && document.querySelector('.tour-art')`)
      await evaluate(`document.querySelector('.tour-card footer:last-child button').click()`)
      await wait(`location.pathname==='/' && document.querySelector('.tour-art')`)
      await end()
      console.log(width,'keyboard, isolated automation demo and exploration history passed')
      await launch('automation',2)
      await evaluate(`document.querySelector('[data-ob-tour="job.new"]').click()`)
      for(const field of ['form','message']){
        await wait(`document.querySelector('[data-ob-tour="job.${field}"]') && document.querySelector('.tour-card .primary:disabled')`)
        const selector=`[data-ob-tour="job.${field}"]`
        await wait(`(()=>{const el=document.querySelector('${selector}'),r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`)
        await evaluate(`(()=>{const el=document.querySelector('${selector}');(el.querySelector('input,textarea')??el).focus()})()`)
        await browser.send('Input.insertText',{text:'A'})
        await wait(`document.querySelector('.tour-card .primary:enabled')`)
        await Bun.sleep(200)
        await browser.send('Input.insertText',{text:' weekly list'})
        assert(await evaluate(`(()=>{const el=document.querySelector('${selector}');return (el.querySelector('input,textarea')??el).value==='A weekly list'})()`))
        await evaluate(`document.querySelector('.tour-card .primary').click()`)
      }
      await wait(`document.querySelector('.tour-card progress').value===4 && document.querySelector('.tour-card .primary:disabled')`)
      if(width<740){
        await evaluate(`(()=>{const el=document.querySelector('[data-ob-tour="job.when"] select');el.value='cron';el.dispatchEvent(new Event('change',{bubbles:true}))})()`)
      }else{
        await evaluate(`document.querySelector('[data-ob-tour="job.when"] input').click()`)
        await wait(`document.querySelector('[role="option"][e-value="cron"]')`)
        await evaluate(`document.querySelector('[role="option"][e-value="cron"]').click()`)
      }
      await wait(`document.querySelector('[data-ob-tour="job.cron"]')`)
      await shot('schedule',650)
      await wait(`(()=>{const el=document.querySelector('[data-ob-tour="job.cron"]'),r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`)
      await evaluate(`(()=>{const el=document.querySelector('[data-ob-tour="job.cron"]');const input=el.querySelector('input')??el;input.focus();input.select()})()`)
      await browser.send('Input.insertText',{text:'0 9 * * 1'})
      await wait(`document.querySelector('.tour-card .primary:enabled')`)
      await evaluate(`document.querySelector('.tour-card .primary').click()`)
      await wait(`document.querySelector('.tour-card progress').value===5 && document.querySelector('.tour-art')`)
      await shot('practice',650)
      assert.equal(jobWrites,0)
      await wait(`(()=>{const b=document.querySelector('[data-ob-tour="job.create"]'),r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`)
      await evaluate(`document.querySelector('[data-ob-tour="job.create"]').click()`)
      await wait(`document.querySelector('.tour-card progress').value===6 && document.querySelector('.tour-art')`)
      await evaluate(`document.querySelector('.tour-card footer:last-child button').click()`)
      await wait(`document.querySelector('[data-ob-tour="preview.create"]') && document.querySelector('.tour-card .primary')`)
      assert(await evaluate(`!document.querySelector('[data-ob-tour="job.create"]')`))
      assert.equal(jobWrites,1);jobWrites=0
      await end()
      console.log(width,'explicit input confirmation and one fixture job creation passed')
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
