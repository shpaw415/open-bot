import {useEffect,useRef,useState} from 'react'
import AgentOrb from './AgentOrb'
import {AmbientBed} from './setup-ambient'
import {keyOf,local,type Tour,type Step,type Progress} from '../../../packages/plugin-kit/src/tours'
import {watchTargets,type Box} from './tour-targets'
import {api} from './api'
import {buildSplitUrl} from './split'
import Markdown from 'react-markdown'

type Props={tour:Tour;steps:Step[];step?:string;mode:Progress['mode'];fr:boolean;highlight?:boolean;go:(s:string)=>void;end:(done:boolean)=>void;browse:()=>void;save:(t:Tour,p:Progress)=>void}
export function Player({tour,steps,step,mode,fr,highlight,go,end,browse,save}:Props){
  const t=(en:string,f:string)=>fr?f:en
  const [index,jump]=useState(Math.max(0,steps.findIndex(s=>s.id===step)))
  const [boxes,draw]=useState<Box[]>([]),[paused,pause]=useState(false),[retry,reload]=useState(0),[missing,miss]=useState(false)
  const [voice,enable]=useState(false),[talking,speak]=useState(false),[asking,ask]=useState(false),[size,resize]=useState([innerWidth,innerHeight])
  const closed=useRef(false),card=useRef<HTMLElement>(null)
  const s=steps[index]??steps[0]??tour.steps[0],ready=boxes.length>0,wait=mode==='guide'&&['click','input','event'].includes(s.advance??'')
  const description=local(s.description,fr),title=local(s.title,fr)
  const exploring=mode==='explore'&&!highlight
  const last=index===steps.length-1
  const demo=mode==='show'
  const [more,options]=useState(false)
  const hint=missing?t('We couldn’t find this on the page. Try again or skip this step.','Cet élément est introuvable. Réessayez ou passez cette étape.'):
    !ready?s.navigate==='manual'?t('Follow the directions above to open the page.','Suivez les indications pour ouvrir la page.'):t('Finding the right spot…','Recherche en cours…'):
    wait?s.advance==='click'?t('Select the highlighted button to continue.','Sélectionnez le bouton indiqué pour continuer.'):
      s.advance==='input'?t('Type in the highlighted field to continue.','Écrivez dans le champ indiqué pour continuer.'):
      s.target==='job.form'?t('Save to start the task, or skip to continue without saving.','Enregistrez pour activer la tâche ou passez cette étape sans enregistrer.'):
      t('This step continues when the action is complete.','La visite continue dès que l’action est terminée.'):''
  const [away,setAway]=useState(false)
  useEffect(()=>{
    if(!exploring||paused)return
    function follow(){
      const match=steps.findIndex(a=>a.page===location.pathname+location.search)
      const i=match>=0?match:steps.findIndex(a=>a.page===location.pathname)
      setAway(i<0)
      if(i>=0&&steps[i].page!==s.page){draw([]);miss(false);jump(i)}
    }
    const timer=setInterval(follow,250)
    return ()=>clearInterval(timer)
  },[exploring,paused,s.id])
  function record(status:Progress['status']){if(!highlight)save(tour,{mode,status,step:s.id})}
  function finish(done:boolean){if(closed.current)return;closed.current=true;record(done?'completed':'ended');end(done)}
  function move(n:number){
    if(n>=steps.length){finish(true);return}
    options(false);draw([]);miss(false);ask(false);pause(false);setAway(false);jump(Math.max(0,n));reload(r=>r+1)
  }
  const next=()=>move(index+1)
  useEffect(()=>{
    const update=()=>resize([innerWidth,innerHeight]);window.addEventListener('resize',update)
    return ()=>window.removeEventListener('resize',update)
  },[])
  useEffect(()=>{
    const page=s.thread?`/chat?thread=${encodeURIComponent(s.thread)}`:s.page
    if((s.navigate!=='manual'||mode==='show')&&(!highlight||location.pathname!==s.page.split('?')[0])&&!(exploring&&location.pathname===page&&!s.split))go(s.split?buildSplitUrl(page,s.split):page)
    card.current?.focus({preventScroll:true})
    if(s.open==='navigation'){
      window.dispatchEvent(new CustomEvent('ob-tour-nav',{detail:true}))
      return ()=>{window.dispatchEvent(new CustomEvent('ob-tour-nav',{detail:false}))}
    }
    if(s.open==='account'){
      const account=document.querySelector<HTMLElement>('[data-ob-tour="account"]')
      if(account?.getAttribute('aria-expanded')==='false')account.click()
      return ()=>{if(account?.getAttribute('aria-expanded')==='true')account.click()}
    }
  },[s.id,retry])
  useEffect(()=>{
    record(paused?'paused':'running')
    if(paused||away)return
    let pending:ReturnType<typeof setTimeout>|undefined
    const advance=()=>{pending??=setTimeout(next,100)}
    const stop=watchTargets(s,tour.plugin,mode,draw,advance,()=>s.optional?advance():miss(true))
    return ()=>{stop();clearTimeout(pending)}
  },[s.id,paused,retry,away])
  useEffect(()=>{
    if(paused||away||!ready||missing||more)return
    const auto=highlight||mode==='show'&&s.advance!=='next'||mode==='guide'&&['timer','ready'].includes(s.advance??'')
    const delay=s.ms??(s.advance==='ready'?800:Math.max(7500,description.length*85))
    const advance=()=>highlight?finish(false):next()
    let timer:ReturnType<typeof setTimeout>|undefined,started=false,disposed=false
    const schedule=(ms:number)=>{clearTimeout(timer);if(!disposed&&auto)timer=setTimeout(advance,ms)}
    const audio=new AmbientBed(active=>{
      if(disposed)return
      speak(active)
      if(active)started=true
      else if(started)schedule(900)
    })
    schedule(voice?Math.max(delay*3,35000):delay)
    if(voice){
      const line=`${title}. ${description}`.replace(/[*`]/g,'')
      const lang=fr?'fr':'en'
      void audio.say(line,'laya',lang,()=>{if(!disposed)void audio.say(line,'browser',lang,()=>schedule(delay))})
    }
    return ()=>{disposed=true;clearTimeout(timer);audio.dispose();speak(false)}
  },[s.id,paused,retry,voice,ready,missing,fr,away,more])
  useEffect(()=>{
    function key(e:KeyboardEvent){
      if(e.key==='Escape'){e.stopImmediatePropagation();if(more)options(false);else if(asking){ask(false);pause(false)}else finish(false);return}
      if(paused||e.target instanceof Element&&e.target.closest('input,textarea,select,[contenteditable]'))return
      if(e.key==='ArrowRight'&&!wait&&!highlight&&ready&&!missing)next()
      if(e.key==='ArrowLeft'&&index>0)move(index-1)
    }
    window.addEventListener('keydown',key,true)
    return ()=>window.removeEventListener('keydown',key,true)
  })
  if(away)return <div className="tour-pick"><button onClick={()=>move(index)}>{t('Return to lesson','Retour à la leçon')}</button><button aria-label={t('End tour','Terminer la visite')} onClick={()=>finish(false)}>×</button></div>
  const [w,h]=size,b=boxes[0],wide=w>740,above=b&&b.y+b.height/2>h/2
  const left=wide&&b?Math.min(w-380,Math.max(16,b.x+b.width/2-180)):16
  const room=above&&b?b.y:b?h-b.y-b.height:h
  const style={left:wide?left:8,...(above?{top:12}:{bottom:12}),maxHeight:asking||more?'85dvh':Math.min(h-24,Math.max(240,room-36),wide?480:h*.49)}
  return <>
    {mode==='show'&&<div className="tour-shield" aria-hidden="true"/>}
    {!paused&&ready&&<svg className="tour-art" aria-hidden="true" key={s.id}>
      <defs><mask id="tour-cut"><rect width="100%" height="100%" fill="white"/>{boxes.map((r,i)=><rect key={i} x={r.x-6} y={r.y-6} width={r.width+12} height={r.height+12} rx="14" fill="black"/>)}</mask></defs>
      <rect width="100%" height="100%" mask="url(#tour-cut)" fill={s.highlight==='spotlight'||s.restrict?'#03071299':'#03071238'}/>
      {boxes.map(({x,y,width:a,height:d},i)=>{
        const u=x+a/2,v=y+d/2,dir=u>w/2?-1:1,dy=v>h/2?-1:1,px=u+dir*Math.min(80,a/3),py=v+dy*(d/2+10)
        return <g key={i} stroke="currentColor" strokeWidth={3} fill="none" strokeLinecap="round" strokeLinejoin="round">
          {s.highlight==='underline'?<path pathLength={1} d={`M${x} ${y+d+5} q${a/2} 5 ${a} -1`}/>:s.highlight==='pulse'||a>w*.7||d>h*.5?<rect className="tour-pulse" x={x-3} y={y-3} width={a+6} height={d+6} rx="14"/>:s.highlight!=='arrow'&&<ellipse pathLength={1} cx={u} cy={v} rx={a*.55+8} ry={d*.61+6} transform={`rotate(-2 ${u} ${v})`}/>}
          {s.arrow!==false&&d<h*.6&&<path pathLength={1} d={`M${px+dir*61} ${py+dy*54} q${-dir*52} 1 ${-dir*61} ${-dy*54} l${-dir*6} ${dy*17} m${dir*6} ${-dy*17} l${dir*15} ${dy*9}`}/>}
          {(mode==='show'||s.highlight==='cursor')&&<g transform={`translate(${u},${v})`}><path className="tour-cursor" fill="currentColor" stroke="white" strokeWidth="1.5" d="M0 0L5 28 12 21 19 32 24 29 17 18 28 16Z"/></g>}
        </g>
      })}
    </svg>}
    <section ref={card} tabIndex={-1} role="dialog" aria-label={title} className="tour-panel tour-card" style={style}>
      <header><AgentOrb state={talking?'working':asking?'thinking':'idle'} size={36}/><small>{tour.plugin||'Laya'} · {paused?t('Paused','En pause'):demo?t('Demo','Démo'):highlight?t('Help','Aide'):exploring?t('Explore','Exploration'):t('Guide','Guide')}</small>
        <button aria-pressed={voice} onClick={()=>enable(!voice)}>{voice?t('Mute','Couper le son'):t('Listen','Écouter')}</button><button aria-label={t('End tour','Terminer la visite')} onClick={()=>finish(false)}>×</button></header>
      {!highlight&&<progress aria-label={t('Progress','Progression')} max={steps.length} value={index+1}/>}
      <div key={s.id} className="tour-copy"><div aria-live="polite" aria-atomic="true">
        {!highlight&&<small>{fr?`Étape ${index+1} sur ${steps.length}`:`Step ${index+1} of ${steps.length}`} · {local(tour.title,fr)}</small>}
        <h3>{title}</h3>
        <Markdown allowedElements={['p','strong','em','code','pre','ul','ol','li','br']} unwrapDisallowed>{description}</Markdown>
        {hint&&!paused&&<p className="tour-hint">{hint}</p>}
      </div>
      {mode==='show'&&s.sample&&<pre>{s.sample}</pre>}
      {!paused&&s.image&&<img src={s.image} alt={title} referrerPolicy="no-referrer"/>}
      {!paused&&s.video&&<video src={s.video} controls/>}
      {s.code&&<pre>{s.code} <button onClick={()=>void navigator.clipboard.writeText(s.code!)}>{t('Copy','Copier')}</button></pre>}
      {asking&&<Questions fr={fr} step={s.id} tour={tour}/>}
      {more&&<nav className="tour-options"><button autoFocus onClick={()=>move(0)}>{t('Start over','Recommencer')}</button>{steps.map((a,i)=><button key={a.id} aria-current={index===i?'step':undefined} onClick={()=>move(i)}>{i+1}. {local(a.title,fr)}</button>)}</nav>}
      </div>
      {!paused&&<footer className="tour-links">
        <button onClick={()=>{options(false);pause(true);ask(true)}}>{t('Ask Laya','Demander à Laya')}</button>
        {highlight?<button onClick={browse}>{t('All tours','Toutes les visites')}</button>:<button aria-expanded={more} onClick={()=>options(!more)}>{more?t('Hide steps','Masquer'):t('All steps','Les étapes')}</button>}
      </footer>}
      <footer>
        {paused?<button className="primary" onClick={()=>{pause(false);ask(false)}}>{t('Resume','Reprendre')}</button>:highlight?<button onClick={()=>finish(false)}>{t('Got it','Compris')}</button>:<>
          {index>0&&<button onClick={()=>move(index-1)}>{t('Back','Retour')}</button>}
          {!missing&&<button onClick={()=>{options(false);pause(true)}}>Pause</button>}
          {(wait||missing||!ready)&&<button onClick={()=>last?finish(false):next()}>{last?t('Leave','Quitter'):t('Skip','Passer')}</button>}
          {missing?<button className="primary" onClick={()=>move(index)}>{t('Retry','Réessayer')}</button>:!wait&&ready&&<button className="primary" onClick={next}>{s.action?local(s.action,fr):last?t('Finish','Terminer'):t('Next','Suivant')} →</button>}
        </>}
      </footer>
    </section>
  </>
}

function Questions({fr,step,tour}:{fr:boolean;step:string;tour:Tour}){
  const [question,type]=useState(''),[answer,reply]=useState(''),[recording,record]=useState(false),[pending,wait]=useState(false)
  const recorder=useRef<MediaRecorder|null>(null),life=useRef(new AbortController())
  useEffect(()=>{const ctl=life.current=new AbortController();return ()=>{ctl.abort();recorder.current?.stream.getTracks().forEach(t=>t.stop())}},[])
  async function mic(){
    if(recording){recorder.current?.stop();return}
    const {signal}=life.current
    let stream:MediaStream|undefined
    try{
      stream=await navigator.mediaDevices.getUserMedia({audio:true})
      if(signal.aborted){stream.getTracks().forEach(t=>t.stop());return}
      const r=recorder.current=new MediaRecorder(stream)
      r.ondataavailable=async e=>{
        r.stream.getTracks().forEach(t=>t.stop());if(signal.aborted)return
        record(false);wait(true)
        const body=new FormData();body.append('audio',e.data,'question.webm')
        try{const res=await fetch('/api/stt',{method:'POST',body,signal});if(!res.ok)throw Error(fr?'Transcription indisponible':'Transcription unavailable');type((await res.json()).text)}catch(e){reply(String(e))}finally{wait(false)}
      }
      r.start();record(true)
    }catch(e){stream?.getTracks().forEach(t=>t.stop());reply(String(e))}
  }
  return <form onSubmit={e=>{e.preventDefault();if(!question.trim()||pending)return;wait(true);void api<{text:string}>('/api/tours',{method:'POST',signal:life.current.signal,body:JSON.stringify({op:'ask',fr,key:keyOf(tour),step,text:question})}).then(a=>reply(a.text)).catch(e=>reply(String(e))).finally(()=>wait(false))}}>
    <input autoFocus maxLength={1500} value={question} placeholder={fr?'Votre question':'Your question'} onChange={e=>type(e.target.value)}/>
    <button type="button" disabled={pending} onClick={mic}>{recording?'Stop':fr?'Dicter':'Dictate'}</button><button disabled={pending||recording}>{pending?'…':fr?'Envoyer':'Send'}</button><p role="status">{answer}</p>
  </form>
}
