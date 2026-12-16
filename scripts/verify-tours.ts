// Exercise the production shell with disposable data, including an opaque frame.
import { launchBrowser } from './bench-browser'
import { handleTours } from '../apps/control/src/tours'
import { openDatabase, type User } from '../packages/db/src/index'
import { pluginFrameBridge } from '../apps/control/src/plugin-frame-bridge'
import { parseTour } from '../packages/plugin-kit/src/tours'
import example from '../examples/stock-dashboard/tour.json'
import assert from 'node:assert/strict'
import {rmSync} from 'node:fs'

const stock=parseTour(example,'plugins','stock-dashboard',['stock'])
const db=openDatabase(':memory:')
const user:User={id:'test',email:'test@example.org',role:'admin',createdAt:1,disabled:false,passwordHash:'',mustChangePassword:false}
db.createUser(user)
db.setSetting('tour:test',JSON.stringify({progress:{},seen:[],auto:false}))
let language='en'
let jobWrites=0
let skillWrites=0
const server=Bun.serve({port:0,hostname:'127.0.0.1',fetch(req){
  const path=new URL(req.url).pathname
  // CronResults claims notifications on shell startup, independently of the lesson.
  if(path.startsWith('/api/cron')&&path!=='/api/cron/notices/claim'&&req.method!=='GET')jobWrites++
  if(path==='/api/me')return Response.json({id:'test',email:'test@example.org',role:'admin',language,model:{providerID:'test',modelID:'test'}})
  if(path==='/api/skills'){
    if(req.method==='PUT'){skillWrites++;return Response.json({name:'weekly',state:'synced',synced:true})}
    return Response.json({skills:[],live:true})
  }
  if(path==='/api/tours'){
    const url=new URL(req.url),agent=req.headers.get('authorization')==='Bearer fixture'
    if(agent||url.search||req.method==='POST')return handleTours(req,url,db,user,agent)
    return handleTours(req,url,db,user).then(async res=>{
      const data=await res.json()
      return Response.json({...data,tours:[...data.tours,stock]})
    })
  }
  if(path.startsWith('/api/desktop'))return Response.json({phase:'running',running:true})
  if(path==='/api/quota')return Response.json({error:'unavailable'},{status:503})
  if(path.startsWith('/api/'))return Response.json([])
  if(/^\/[\w.-]+\.(js|css)$/.test(path))return new Response(Bun.file('apps/web/dist'+path))
  return new Response(Bun.file('apps/web/dist/index.html'))
}})
try{
  async function cli(args:string[],input=''){
    const proc=Bun.spawn(['bash','scripts/ob-tour.sh',...args],{env:{...process.env,OPEN_BOT_LLM_TOKEN:'fixture',OPEN_BOT_CONTROL_URL:server.url.origin},stdin:new Blob([input]),stdout:'pipe',stderr:'pipe'})
    const output=await new Response(proc.stdout).text()
    assert.equal(await proc.exited,0,output+await new Response(proc.stderr).text())
    return output.trim()
  }
  const target=JSON.parse(await cli(['targets','search','one time reminder']))[0].id
  assert.equal(target,'job.once')
  const draft=await cli(['draft',target])
  await cli(['validate','-'],draft)
  const id=JSON.parse(await cli(['create','-'],draft)).id
  const skill=JSON.parse(await cli(['create','-'],await cli(['draft','skill.save']))).id
  assert.equal(await cli(['offer',id]),`[[ob-tour:${id}]]`)
  assert.equal(await cli(['highlight','job.new']),'[[ob-tour:target.job.new:highlight]]')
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
      const escape=()=>browser.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
      await evaluate(`document.querySelector('.tour-entry').focus()`)
      await evaluate(`document.querySelector('.tour-entry').click()`)
      await wait(`document.querySelector('.tour-panel article')`)
      await shot('library')
      {
        await wait(`document.activeElement.matches('.tour-panel header button')`)
        await evaluate(`document.querySelector('.tour-panel input[type=search]').focus()`)
        await browser.send('Input.insertText',{text:language==='fr'?'lundi':'Monday'})
        await wait(`document.querySelector('.tour-hit')`)
        assert(await evaluate(`Array.from(document.querySelectorAll('.tour-hit')).some(b=>b.textContent.includes('0 9 * * 1'))`),'Search must preserve cron wildcards')
        await shot('search')
        assert(await evaluate(`document.activeElement.type==='search'`),'Search lost keyboard focus')
        await evaluate(`document.querySelector('.tour-hit').click()`)
        await wait(`document.querySelector('.tour-choices')`)
        await escape()
        await wait(`document.activeElement.type==='search' && document.querySelector('.tour-hit')`)
        await escape()
        await wait(`document.activeElement.type==='search' && !document.querySelector('.tour-hit')`)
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
          const tree=await browser.send('Accessibility.getFullAXTree')
          const names=tree.result?.nodes.filter((n:{role:{value:string}})=>n.role.value==='button').map((n:{name?:{value:string}})=>n.name?.value)
          const expected=language==='fr'?['Écouter','Réduire','Terminer la visite','Pause']:['Listen','End tour','Pause']
          for(const label of expected)assert(names?.includes(label),`Missing accessible button: ${label}`)
          await evaluate(`document.querySelector('.tour-links button:last-child').click()`)
          await wait(`document.querySelector('.tour-options')`)
          await shot('steps')
          await escape()
          await wait(`!document.querySelector('.tour-options') && document.activeElement.matches('.tour-links button:last-child')`)
          await evaluate(`void(window.firstAnnouncement=document.querySelector('.tour-copy [aria-live="polite"]'))`)
        }
        if(path==='/chat'){
          assert(await evaluate(`window.firstAnnouncement.isConnected && window.firstAnnouncement.textContent.includes('${language==='fr'?'Étape 2 sur 6':'Step 2 of 6'}')`),'Step update should reach the existing live region')
          if(width<900){
            const viewport=(height:number)=>browser.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false})
            await evaluate(`document.querySelector('[data-ob-tour="chat.write"] textarea').focus()`)
            await viewport(width===320?310:430)
            await wait(`document.querySelector('.tour-typing-bar')`)
            await browser.send('Input.insertText',{text:'Trois soupers'})
            await wait(`document.activeElement.value==='Trois soupers' && document.activeElement.getBoundingClientRect().bottom<=document.querySelector('.tour-card').getBoundingClientRect().top`)
            await shot('typing')
            const point=await evaluate(`(()=>{const r=document.querySelector('.tour-reminder').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`)
            for(const type of ['mousePressed','mouseReleased'])await browser.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1})
            await wait(`document.querySelector('.tour-recall') && document.activeElement.value==='Trois soupers'`)
            await shot('reminder')
            await evaluate(`document.activeElement.select()`)
            await browser.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8})
            await viewport(height)
            await wait(`!document.querySelector('.tour-typing-bar')`)
          }
        }
        console.log(width,path,await evaluate(`document.querySelector('.tour-card h3').innerText`))
        await evaluate(`document.querySelector('.tour-card .primary').click()`)
      }
      await wait(`document.querySelector('.tour-panel article')`)
      await evaluate(`document.querySelector('.tour-panel header button').click()`)
      await wait(`document.activeElement.matches('.tour-entry')`)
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
      if(width<900){
        await evaluate(`document.querySelector('.tour-tip').click()`)
        await wait(`document.querySelector('.tour-explore .tour-copy')`)
        await shot('explore-expanded')
      }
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
      assert(await evaluate(`Array.from(document.querySelectorAll('.tour-card header,.tour-card footer')).every(row=>row.scrollWidth<=row.clientWidth && row.clientHeight<60)`),'Keep playback controls on one line')
      await wait(`(()=>{const el=document.querySelector('[data-ob-tour="job.cron"]'),r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`)
      if(width<=390){
        await wait(`(()=>{const el=document.querySelector('.tour-fill'),r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`)
        await evaluate(`document.querySelector('.tour-fill').click()`)
      }else{
        await evaluate(`(()=>{const picker=document.querySelector('[data-ob-tour="job.cron"] select');picker.value='custom';picker.dispatchEvent(new Event('change',{bubbles:true}))})()`)
        await evaluate(`(()=>{const input=document.querySelector('[data-ob-tour="job.cron"] input');input.focus();input.select()})()`)
        await browser.send('Input.insertText',{text:'0 9 * * 1'})
      }
      await wait(`document.querySelector('.tour-card .primary:enabled')`)
      await shot('draft')
      assert.equal(jobWrites,0)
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
      await evaluate(`window.dispatchEvent(new CustomEvent('ob-tour',{detail:{id:'${id}'}}))`)
      await wait(`document.querySelectorAll('.tour-choices button').length===1`)
      await evaluate(`document.querySelector('.tour-choices button').click()`)
      await wait(`document.querySelector('.tour-art') && document.querySelector('[data-ob-tour="job.new"]')`)
      await evaluate(`document.querySelector('[data-ob-tour="job.new"]').click()`)
      await wait(`document.querySelector('.tour-card progress').value===2 && document.querySelector('[data-ob-tour="job.when"]')`)
      if(width<740){
        await evaluate(`(()=>{const el=document.querySelector('[data-ob-tour="job.when"] select');el.value='once';el.dispatchEvent(new Event('change',{bubbles:true}))})()`)
      }else{
        await evaluate(`document.querySelector('[data-ob-tour="job.when"] input').click()`)
        await wait(`document.querySelector('[role="option"][e-value="once"]')`)
        await evaluate(`document.querySelector('[role="option"][e-value="once"]').click()`)
      }
      await wait(`document.querySelector('[data-ob-tour="job.once"]')`)
      await evaluate(`document.querySelector('.tour-card .primary').click()`)
      await wait(`document.querySelector('.tour-card progress').value===3 && document.querySelector('.tour-art')`)
      await end()
      assert.equal(jobWrites,0)
      console.log(width,'CLI-generated personal guide reached one-time scheduling without saving')
      if(width===1280){
        await evaluate(`window.dispatchEvent(new CustomEvent('ob-tour',{detail:{id:'${skill}',step:'step-4'}}))`)
        await wait(`document.querySelector('.tour-choices button')`)
        await evaluate(`document.querySelector('.tour-choices button').click()`)
        await wait(`document.querySelector('.tour-card progress')?.value===4`)
        await wait(`document.querySelector('.tour-card progress')?.value===1 && document.querySelector('.tour-art')`)
        await evaluate(`document.querySelector('[data-ob-tour="skill.new"]').click()`)
        for(const [i,field] of ['name','description','instructions'].entries()){
          const selector=`[data-ob-tour="skill.${field}"]`
          await wait(`document.querySelector('.tour-card progress').value===${i+2} && document.querySelector('${selector}') && document.querySelector('.tour-art')`)
          await evaluate(`(()=>{const el=document.querySelector('${selector}');(el.querySelector('input,textarea')??el).focus()})()`)
          await browser.send('Input.insertText',{text:i?'Summarize weekly notes.':'weekly'})
          await wait(`document.querySelector('.tour-card .primary:enabled')`)
          await evaluate(`document.querySelector('.tour-card .primary').click()`)
        }
        await wait(`document.querySelector('.tour-card progress').value===5 && document.querySelector('.tour-art') && document.querySelector('[data-ob-tour="skill.save"]:enabled')`)
        await evaluate(`document.querySelector('[data-ob-tour="skill.save"]').click()`)
        await wait(`!document.querySelector('[data-ob-tour="skill.save"]') && document.querySelector('.tour-card .primary')?.innerText.includes('Finish')`)
        await evaluate(`document.querySelector('.tour-card .primary').click()`)
        await wait(`!document.querySelector('.tour-card')`)
        assert.equal(skillWrites,1)
        console.log(width,'resumed skill guide recovered its editor and finished after a single fixture save')
      }
      const html=`${pluginFrameBridge({db:false})}<input id="name-input"><input id="qty-input">`
      await evaluate(`(()=>{const f=document.createElement('iframe');f.dataset.tourFrame='stock-dashboard';f.dataset.tourTab='stock-dashboard:stock';f.sandbox='allow-scripts';f.srcdoc=${JSON.stringify(html)};document.querySelector('#ob-main').append(f);history.replaceState(null,'','/stock-dashboard:stock');window.dispatchEvent(new CustomEvent('ob-tour',{detail:{id:'${stock.id}',step:'item',highlight:true}}))})()`)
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
