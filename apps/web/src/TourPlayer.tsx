import {useEffect,useLayoutEffect,useRef,useState} from 'react'
import AgentOrb from './AgentOrb'
import {AmbientBed} from './setup-ambient'
import {keyOf,local,type Tour,type Step,type Progress} from '../../../packages/plugin-kit/src/tours'
import {cycleFocus,resumeIndex,watchTargets,type Box} from './tour-targets'
import {api} from './api'
import {buildSplitUrl} from './split'
import Markdown from 'react-markdown'
import {TourVoice} from './TourVoice'
import type {GuideChoice} from '../../../packages/ai/src/guide-names'

type Props={tour:Tour;steps:Step[];step?:string;mode:Progress['mode'];fr:boolean;highlight?:boolean;go:(s:string)=>void;end:(done:boolean)=>void;browse:()=>void;save:(t:Tour,p:Progress)=>void}
export function Player({tour,steps,step,mode,fr,highlight,go,end,browse,save,guide='Laya',assistant}:Props & {guide?:string;assistant?:GuideChoice}){
  const showcase=tour.id==='openbot.floating-voice'&&!highlight
  const scene=useRef<HTMLDivElement>(null)
  const t=(en:string,f:string)=>fr?f:en
  const [index,jump]=useState(()=>resumeIndex(tour.steps,steps,step))
  const visited=useRef<number[]>([]),following=useRef(false)
  const [practiced,setPracticed]=useState(false)
  const [filled,confirmInput]=useState(false),[compact,collapse]=useState(false)
  const [boxes,draw]=useState<Box[]>([]),[paused,pause]=useState(false),[retry,reload]=useState(0),[missing,miss]=useState(false)
  const [voice,enable]=useState(showcase),[talking,speak]=useState(false),[asking,ask]=useState(false),[size,resize]=useState([innerWidth,innerHeight])
  const closed=useRef(false),card=useRef<HTMLElement>(null)
  const current=steps[index],demo=mode==='show'
  const example=demo&&tour.id.startsWith('openbot.')?current.example:undefined
  const reviewing=practiced&&current.id!=='result'
  const form=(example||reviewing)&&current.page==='/automations?job=new'
  const s=form?{...current,page:'/automations',target:`preview.${current.id}`}:current
  const ready=showcase||boxes.length>0,wait=mode==='guide'&&!reviewing&&['click','input','event'].includes(s.advance??'')
  const exploring=mode==='explore'&&!highlight&&!showcase
  const preview=demo||reviewing||showcase
  const title=preview&&current.target==='job.create'?t('A weekly task in action','La tâche en action'):local(s.title,fr)
  const description=preview&&current.target==='job.create'?t('The example is active on Mondays. Nothing has been scheduled in your account.','Dans la démo, la tâche est active le lundi. Rien n’est planifié dans votre compte.'):
    preview&&current.target==='job.when'?t('The last number, 1, sets Monday. The first two set the time to 09:00 UTC.','Le dernier chiffre, 1, indique le lundi. Les deux premiers règlent l’heure à 9 h UTC.'):
    exploring&&current.target==='job.create'?t('Create starts a real schedule. Cancel to leave without saving.','Créer active une vraie tâche. Annuler permet de quitter sans enregistrer.'):
    local(s.description,fr)
  const last=index===steps.length-1
  const [more,options]=useState(false)
  const hint=missing?t('We couldn’t find this on the page. Try again or skip this step.','Cet élément est introuvable. Réessayez ou passez cette étape.'):
    !ready?s.navigate==='manual'?t('Follow the directions above to open the page.','Suivez les indications pour ouvrir la page.'):t('Finding the right spot…','Recherche en cours…'):
    wait?s.advance==='click'?t('Select the highlighted button to continue.','Sélectionnez le bouton indiqué pour continuer.'):
      s.target==='job.when'||s.target==='job.create'?'':
      s.advance==='input'?t('Fill in the highlighted fields, then choose Next.','Remplissez les champs indiqués, puis choisissez Suivant.'):
      t('This step continues when the action is complete.','La visite continue dès que l’action est terminée.'):''
  const [away,setAway]=useState(false)
  useEffect(()=>{
    if(!exploring||paused)return
    function follow(){
      const match=steps.findIndex(a=>a.page===location.pathname+location.search)
      const i=match>=0?match:steps.findIndex(a=>a.page===location.pathname)
      setAway(i<0)
      if(i>=0&&steps[i].page!==s.page)move(i,'follow')
    }
    const timer=setInterval(follow,250)
    return ()=>clearInterval(timer)
  },[exploring,paused,s.id])
  function record(status:Progress['status']){if(!highlight)save(tour,{mode,status,step:s.id})}
  function finish(done:boolean){if(closed.current)return;closed.current=true;record(done?'completed':'ended');end(done)}
  function move(n:number,kind:'back'|'follow'|'restart'|'skip'|'go'='go'){
    if(n>=steps.length){finish(true);return}
    if(kind==='restart'){visited.current=[];setPracticed(false)}
    else if(kind!=='back'&&kind!=='skip'&&n!==index)visited.current.push(index)
    following.current=kind==='follow'
    if(!following.current)collapse(false)
    confirmInput(false)
    options(false);draw([]);miss(false);ask(false);pause(false);setAway(false);jump(Math.max(0,n));reload(r=>r+1)
  }
  function back(){const n=visited.current.pop();if(n!==undefined)move(n,'back')}
  const skip=()=>last?finish(false):move(index+1,s.optional&&!ready?'skip':'go')
  const next=()=>move(index+1)
  useEffect(()=>{
    const vv=window.visualViewport
    const update=()=>resize([innerWidth,vv?.height??innerHeight,vv?.offsetTop??0])
    update();window.addEventListener('resize',update);vv?.addEventListener('resize',update);vv?.addEventListener('scroll',update)
    return ()=>{window.removeEventListener('resize',update);vv?.removeEventListener('resize',update);vv?.removeEventListener('scroll',update)}
  },[])
  const [w,h,offset=0]=size,wide=w>899
  useLayoutEffect(()=>{
    const panel=card.current
    if(!panel||wide||away||exploring||more||asking)return
    const root=document.documentElement
    const adjust=()=>root.style.setProperty('--tour-room',`${Math.max(140,panel.getBoundingClientRect().top-10)}px`)
    const observer=new ResizeObserver(adjust)
    observer.observe(panel);adjust()
    return ()=>{observer.disconnect();root.style.removeProperty('--tour-room')}
  },[wide,h,offset,away,compact,more,asking,exploring])
  useEffect(()=>{
    if(showcase){
      const field=scene.current?.querySelector('textarea')
      if(s.id==='draft'&&field){field.focus();field.setSelectionRange(field.value.length,field.value.length)}
      else (scene.current?.querySelector<HTMLButtonElement>('button:enabled')??card.current)?.focus()
      return
    }
    if(following.current)return
    const page=s.thread?`/chat?thread=${encodeURIComponent(s.thread)}`:s.page
    const destination=s.split?buildSplitUrl(page,s.split):page
    if((s.navigate!=='manual'||demo)&&(!highlight||location.pathname!==s.page.split('?')[0])&&location.pathname+location.search!==destination&&!(exploring&&location.pathname===page&&!s.split))go(destination)
    if(!exploring)card.current?.focus({preventScroll:true})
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
    if(showcase||paused||away||compact&&!wait)return
    let pending:ReturnType<typeof setTimeout>|undefined
    const advance=()=>{pending??=setTimeout(()=>{
      if(tour.id==='openbot.automation'&&mode==='guide'&&current.id==='create')setPracticed(true)
      next()
    },100)}
    const stop=watchTargets(s,tour.plugin,reviewing?'explore':mode,draw,advance,()=>s.optional?skip():miss(true),confirmInput)
    return ()=>{stop();clearTimeout(pending)}
  },[s.id,paused,retry,away,compact,reviewing])
  useEffect(()=>{
    if(showcase||paused||away||compact||!ready||missing||more)return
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
  },[s.id,paused,retry,voice,ready,missing,fr,away,more,compact])
  useEffect(()=>{
    function key(e:KeyboardEvent){
      if(e.isComposing)return
      if(e.key==='Tab'&&card.current&&(showcase||demo||asking||more)){cycleFocus(e,scene.current?[scene.current,card.current]:[card.current]);return}
      if(e.key==='Escape'){
        e.stopImmediatePropagation()
        if(more){options(false);card.current?.querySelector<HTMLButtonElement>('.tour-links button:last-child')?.focus()}
        else if(asking){ask(false);pause(false);card.current?.focus({preventScroll:true})}
        else if(showcase&&s.id==='transcript'&&!paused)next()
        else finish(false)
        return
      }
      if(paused||more||away||compact||e.target instanceof Element&&e.target.closest('input,textarea,select,[contenteditable]'))return
      if(exploring&&e.target instanceof Node&&!card.current?.contains(e.target))return
      if(e.key==='ArrowRight'&&!wait&&!highlight&&!exploring&&ready&&!missing)next()
      if(e.key==='ArrowLeft')back()
    }
    window.addEventListener('keydown',key,true)
    return ()=>window.removeEventListener('keydown',key,true)
  })
  if(away)return <div className="tour-pick"><button onClick={()=>move(index)}>{t('Return to lesson','Retour à la leçon')}</button><button aria-label={t('End tour','Terminer la visite')} onClick={()=>finish(false)}>×</button></div>
  const b=boxes[0],above=wide&&b&&b.y+b.height/2>h/2
  const side=wide&&b&&(b.x+b.width+400<=w||b.x>=400)
  const left=side?(b.x+b.width+400<=w?b.x+b.width+24:b.x-388):wide&&b?Math.min(w-380,Math.max(16,b.x+b.width/2-182)):16
  const room=above&&b?b.y:b?h-b.y-b.height:h
  const expanded=asking||more
  const position=side&&!expanded?{top:Math.max(12,Math.min(h-400,b.y+b.height/2-145))}:
    above&&!expanded?{bottom:Math.min(h-232,Math.max(12,h-b.y+20))}:{bottom:Math.max(0,innerHeight-h-offset)+10}
  const style=showcase&&wide?{left:w/2+65,top:'50%',transform:'translateY(-50%)',maxHeight:h-24}:{left:wide?left:8,...position,maxHeight:expanded?h*.82:side?Math.min(380,h-24):wide?Math.min(h-24,Math.max(220,room-24),480):Math.min(h-16,Math.max(226,h*.49))}
  if(compact)return <button className="tour-pick tour-orb" onClick={()=>collapse(false)}><AgentOrb state="idle" size={32}/>{title}</button>
  return <>
    {preview&&<div className={`tour-shield${form||showcase?' tour-stage':''}`} aria-hidden="true"/>}
    {showcase&&<div ref={scene} className="tour-voice" inert={paused||more} data-paused={paused||more}>
      <TourVoice assistant={assistant} fr={fr} step={s.id} paused={paused||more} sound={voice} auto={demo} next={next} run={retry}/>
    </div>}
    {form&&<div className="tour-simulation" data-paused={paused||more}>
      <strong>{reviewing?t('Already created · Example only','Déjà créée · Exemple seulement'):t('New automation · Preview','Nouvelle automatisation · Aperçu')}</strong>
      {steps.filter(a=>a.page===current.page&&a.example).map(a=>{
        const row=a.example!,active=a.id===current.id
        return <div data-ob-tour={`preview.${a.id}`} key={a.id}>
          <small>{local(row.label,fr)}</small>
          <div key={current.id} className={active?'tour-typing':''}>{steps.indexOf(a)<=index?local(row.value,fr):'—'}</div>
          {active&&row.result&&<strong className="tour-result">{local(row.result,fr)}</strong>}
        </div>
      })}
    </div>}
    {!showcase&&!paused&&ready&&<svg className="tour-art" aria-hidden="true" key={s.id}>
      <defs><mask id="tour-cut"><rect width="100%" height="100%" fill="white"/>{boxes.map((r,i)=><rect key={i} x={r.x-6} y={r.y-6} width={r.width+12} height={r.height+12} rx="14" fill="black"/>)}</mask></defs>
      {!exploring&&<rect width="100%" height="100%" mask="url(#tour-cut)" fill={s.highlight==='spotlight'||s.restrict?'#03071299':'#03071238'}/>}
      {boxes.map(({x,y,width:a,height:d},i)=>{
        const u=x+a/2,v=y+d/2,dir=u>w/2?-1:1,dy=v>h/2?-1:1,px=u+dir*Math.min(80,a/3),py=v+dy*(d/2+10)
        return <g key={i} stroke="currentColor" strokeWidth={3} fill="none" strokeLinecap="round" strokeLinejoin="round">
          {s.highlight==='underline'?<path pathLength={1} d={`M${x} ${y+d+5} q${a/2} 5 ${a} -1`}/>:s.highlight==='pulse'||a>160||d>h*.5||s.target==='job.create'?<rect className={exploring?'':'tour-pulse'} x={x-3} y={y-3} width={a+6} height={d+6} rx="12"/>:s.highlight!=='arrow'&&<ellipse pathLength={1} cx={u} cy={v} rx={a*.55+8} ry={d*.61+6} transform={`rotate(-2 ${u} ${v})`}/>}
          {!exploring&&(s.highlight==='arrow'||wide&&s.arrow!==false&&a<160&&!demo)&&d<h*.6&&<path pathLength={1} d={`M${px+dir*61} ${py+dy*54} q${-dir*52} 1 ${-dir*61} ${-dy*54} l${-dir*6} ${dy*17} m${dir*6} ${-dy*17} l${dir*15} ${dy*9}`}/>}
          {demo&&<g transform={`translate(${a>180?x+a-42:u},${v})`}><path className="tour-cursor" fill="currentColor" stroke="white" strokeWidth="1.5" d="M0 0L5 28 12 21 19 32 24 29 17 18 28 16Z"/></g>}
        </g>
      })}
    </svg>}
    <section ref={card} tabIndex={-1} role="dialog" aria-modal={demo||undefined} aria-label={title} className={`tour-panel tour-card${exploring?' tour-explore':''}`} style={style}>
      <header><span className="tour-avatar"><AgentOrb state={talking?'working':asking?'thinking':'idle'} size={32}/></span><small>{paused?t('Paused','En pause'):preview?t('Demo','Démo'):highlight?t('Help','Aide'):exploring?t('Explore','Exploration'):t('Guide','Guide')}{!highlight&&!exploring&&` · ${index+1}/${steps.length}`}</small>
        {(!wide||exploring)&&!preview&&!expanded&&!highlight&&<button aria-label={t('Minimize','Réduire')} onClick={()=>collapse(true)}>⌄</button>}
        <button aria-pressed={voice} onClick={()=>enable(!voice)}>{voice?t('Mute','Couper le son'):t('Listen','Écouter')}</button><button aria-label={t('End tour','Terminer la visite')} onClick={()=>finish(false)}>×</button></header>
      {!highlight&&!exploring&&<progress aria-label={t('Progress','Progression')} max={steps.length} value={index+1}/>}
      <div key={s.id} className="tour-copy">{!more&&<><div aria-live="polite" aria-atomic="true">
        {(wide||tour.plugin)&&!exploring&&<small>{tour.plugin&&`${tour.plugin} · `}{local(tour.title,fr)}</small>}
        <h3>{title}</h3>
        {example&&!form&&ready&&<div className="tour-example" data-paused={paused||more}>
          <small>{t('Example','Exemple')} · {local(example.label,fr)}</small>
          <div className="tour-typing">{local(example.value,fr)}</div>
          {example.result&&<strong className="tour-result">{local(example.result,fr)}</strong>}
        </div>}
        <Markdown allowedElements={['p','strong','em','code','pre','ul','ol','li','br']} unwrapDisallowed>{description}</Markdown>
        {hint&&!paused&&<p className="tour-hint">{hint}</p>}
      </div>
      {mode==='show'&&s.sample&&<pre>{s.sample}</pre>}
      {!paused&&s.image&&<img src={s.image} alt={title} referrerPolicy="no-referrer"/>}
      {!paused&&s.video&&<video src={s.video} controls/>}
      {s.code&&<pre>{s.code} <button onClick={()=>void navigator.clipboard.writeText(s.code!)}>{t('Copy','Copier')}</button></pre>}
      {asking&&<Questions fr={fr} step={s.id} tour={tour}/>}
      </>}
      {more&&<nav className="tour-options" aria-label={local(tour.title,fr)}><h3>{local(tour.title,fr)}</h3><button onClick={()=>move(0,'restart')}>{t('Start over','Recommencer')}</button>{steps.map((a,i)=><button key={a.id} autoFocus={index===i} aria-current={index===i?'step':undefined} onClick={()=>move(i)}>{i+1}. {local(a.title,fr)}</button>)}</nav>}
      </div>
      {!paused&&<footer className="tour-links">
        {!showcase&&<button onClick={()=>{options(false);pause(true);ask(true)}}>{t(`Ask ${guide}`,`Demander à ${guide}`)}</button>}
        {highlight?<button onClick={browse}>{t('All tours','Toutes les visites')}</button>:<button aria-expanded={more} onClick={()=>options(!more)}>{more?t('Close list','Fermer la liste'):exploring?t('Explore topics','À explorer'):t('All steps','Les étapes')}</button>}
      </footer>}
      {!more&&<footer>
        {paused?<button className="primary" onClick={()=>{pause(false);ask(false)}}>{t('Resume','Reprendre')}</button>:highlight?<button onClick={()=>finish(false)}>{t('Got it','Compris')}</button>:<>
          {visited.current.length>0&&<button onClick={back}>{t('Back','Retour')}</button>}
          {exploring?<button onClick={()=>finish(true)}>{t('Done exploring','Terminer')}</button>:<>
          {!missing&&<button className="tour-pause" onClick={()=>{options(false);pause(true)}}>Pause</button>}
          {(wait||missing||!ready)&&<button onClick={skip}>{last?t('Leave','Quitter'):t('Skip','Passer')}</button>}
          {wait&&s.advance==='input'&&ready&&!missing&&<button className="primary" disabled={!filled} onClick={next}>{last?t('Finish','Terminer'):t('Next','Suivant')} →</button>}
          {missing?<button className="primary" onClick={()=>move(index)}>{t('Retry','Réessayer')}</button>:!wait&&ready&&<button className="primary" onClick={next}>{s.action?local(s.action,fr):last?t('Finish','Terminer'):t('Next','Suivant')} →</button>}
          </>}
        </>}
      </footer>}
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
