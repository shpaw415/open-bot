import type {Step,Progress} from '../../../packages/plugin-kit/src/tours'

export type Box={x:number;y:number;width:number;height:number}
export function visitPath(steps:Step[],admin:boolean,team:boolean,mobile:boolean){
  const flags={admin,team,mobile,desktop:!mobile,personal:!team}
  const path:Step[]=[]
  for(let i=0;i<steps.length;i++){
    const step=steps[i],match=!step.when||flags[step.when]
    if(match)path.push(step)
    const next=match?step.next:step.alternate
    if(next)i=Math.max(i,steps.findIndex(s=>s.id===next)-1)
  }
  return path
}
export function clip(box:number[],frame:Box):Box|null{
  if(!Array.isArray(box)||box.length!==4||!box.every(Number.isFinite))return null
  const [l,t,w,h]=box,x=Math.max(0,l),y=Math.max(0,t)
  const width=Math.min(frame.width,l+w)-x,height=Math.min(frame.height,t+h)-y
  return width>0&&height>0?{x:frame.x+x,y:frame.y+y,width,height}:null
}
export const frames=()=>Array.from(document.querySelectorAll<HTMLIFrameElement>('iframe[data-tour-frame]'))
export function watchTargets(step:Step,owner:string|undefined,mode:Progress['mode'],render:(b:Box[])=>void,advance:()=>void,missing:()=>void){
  const demo=mode==='show',within=owner&&step.page.startsWith(`/${owner}:`)
  const names=[step.target??'page',...step.targets??[]]
  const nonce=()=>crypto.getRandomValues(new Uint32Array(4)).join('-')
  let token=nonce(),frame:HTMLIFrameElement|undefined,relative:number[][]=[],nodes:HTMLElement[]=[],last='',lost=Date.now(),failed=false
  const ctl=new AbortController(),opts={signal:ctl.signal,capture:true}
  const opened=new Set<HTMLDetailsElement>()
  const stop=()=>frame?.contentWindow?.postMessage({source:'open-bot-shell',type:'ob-tour-watch',stop:true,token},'*')
  const resetFrame=()=>{relative=[];token=nonce();lost=Date.now()}
  function measure(){
    let boxes:Box[]=[]
    if(location.pathname===step.page.split('?')[0]){
      if(step.open==='details')for(const el of document.querySelectorAll<HTMLDetailsElement>('#ob-main details:not([open])')){
        if(Array.from(el.querySelectorAll<HTMLElement>('[data-ob-tour]')).some(n=>names.includes(n.dataset.obTour??''))){opened.add(el);el.open=true}
      }
      if(within){
        const current=frames().find(f=>f.dataset.tourFrame===owner&&f.closest('#ob-main')&&f.getClientRects().length)
        if(frame!==current){stop();frame?.removeEventListener('load',resetFrame);frame=current;resetFrame();frame?.addEventListener('load',resetFrame,{signal:ctl.signal})}
        if(frame){
          if(!relative.length)frame.contentWindow?.postMessage({source:'open-bot-shell',type:'ob-tour-watch',token,names,step:step.id,demo,restrict:mode==='guide'&&step.restrict,callback:mode==='explore'?undefined:step.callback,waitCallback:step.advance==='event',sample:demo?step.sample:undefined},'*')
          const r=frame.getBoundingClientRect()
          boxes=relative.map(b=>clip(b,r)).filter((b):b is Box=>!!b)
        }
      }else{
        const next=names.map(n=>Array.from(document.querySelectorAll<HTMLElement>('[data-ob-tour]')).find(el=>el.dataset.obTour===n&&(!el.dataset.tourOwner||el.dataset.tourOwner===owner)&&!el.closest('#ob-main-2')&&el.getClientRects().length))
        if(!next[0]&&['apps.search','home.start','projects.add','chat.tools'].includes(names[0]))next[0]=document.getElementById('ob-main')??undefined
        if(next[0]&&next[0]!==nodes[0])next[0].scrollIntoView?.({block:'center',inline:'nearest'})
        nodes=next.filter((n):n is HTMLElement=>!!n)
        boxes=nodes.map(n=>n.getBoundingClientRect()).filter(r=>r.width&&r.height)
      }
    }
    if(boxes.length!==names.length)boxes=[]
    const key=JSON.stringify(boxes)
    if(key!==last){render(boxes);last=key}
    if(boxes.length)lost=Date.now()
    else if(!failed&&step.navigate!=='manual'&&Date.now()-lost>(within?12000:3500)){failed=true;missing()}
  }
  window.addEventListener('message',e=>{
    const d=e.data
    if(!frame||frame.contentWindow!==e.source||d?.source!=='open-bot-frame'||d.type!=='ob-tour-report'||d.token!==token)return
    if(d.kind==='measure'&&Array.isArray(d.boxes)&&d.boxes.length<=names.length)relative=d.boxes
    if(d.kind==='error'){failed=true;missing();return}
    if(!failed&&mode==='guide'&&step.advance===d.kind&&['click','input','event'].includes(d.kind))advance()
  },opts)
  function interact(e:Event){
    const el=e.target
    if(!(el instanceof Element)||el.closest('.ob-tour'))return
    const hit=nodes.some(n=>n.contains(el))
    if(e instanceof KeyboardEvent&&e.key==='Escape')return
    if(demo||mode==='guide'&&step.restrict&&!hit){e.stopImmediatePropagation();e.preventDefault();return}
    if(mode==='guide'&&hit&&e.type===step.advance&&(e.type==='click'||e.type==='input'&&((el as HTMLInputElement).value||el.textContent)))advance()
  }
  for(const type of ['pointerdown','click','beforeinput','input','submit','keydown'])window.addEventListener(type,interact,opts)
  if(step.target==='job.form'&&step.advance==='event'&&mode==='guide')window.addEventListener('ob-tour-job-created',advance,opts)
  if(step.page==='/chat'&&step.advance==='event'&&mode==='guide')window.addEventListener('ob-tour-idle',e=>{
    const session=new URLSearchParams(location.search).get('thread')
    if(session&&location.pathname==='/chat'&&(e as CustomEvent).detail===session)advance()
  },opts)
  measure()
  const timer=setInterval(measure,120)
  return ()=>{clearInterval(timer);ctl.abort();stop();for(const el of opened)el.open=false}
}
