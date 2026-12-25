import {useCallback, useEffect,useLayoutEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {guideName} from '../../../packages/ai/src/guide-names'
import {dashboardMap} from '../../../packages/plugin-kit/src/tour-map'
import {type Catalog,keyOf,local,type Progress,type Step,type Text, type Tour} from '../../../packages/plugin-kit/src/tours'
import {api,type Me} from './api'
import {bindTourTools,type TourControls} from './companion-tours'
import {useOverlayA11y} from './dialog-a11y'
import type {PluginTab} from './plugin-tabs'
import {normalizeSearchText} from './search'
import {Player} from './TourPlayer'
import {resolveTourLocation,tourPageKey} from './tour-location'
import {takeSetupChoice} from './tour-setup'
import {frames,matchesTourPage,resumeIndex, visitPath} from './tour-targets'
import {tourText} from './tour-text'
import './tours.css'

type Mode=Progress['mode']
const modeIcons={
  show:'M8 5v14l11-7z',
  guide:'M4 4l6 16 2.5-7.5L20 10z M14 14l6 6',
  explore:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M16 8l-2 6-6 2 2-6z',
}
type Offer={tour:Tour;step?:string;thread?:string;highlight?:boolean;automatic?:string}
type Run=Offer&{mode:Mode;origin:string;steps:Step[];instance:number;companion:boolean}
const groups:Record<string,Text>={start:{en:'Getting started',fr:'Premiers pas'},agents:'Agents',work:{en:'Workflows',fr:'Flux de travail'},creative:{en:'Creative tools',fr:'Création'},plugins:{en:'Plugins',fr:'Extensions'},stack:{en:'Plugin stacks',fr:'Packs d’extensions'},advanced:{en:'Advanced',fr:'Avancé'},admin:'Administration',new:{en:'What’s new',fr:'Nouveautés'},org:'Organisation',personal:{en:'My tours',fr:'Mes visites'}}
export const post=<T=unknown>(body:object,signal?:AbortSignal)=>api<T>('/api/tours',{method:'POST',body:JSON.stringify(body),signal})
export function Tours({me,path,go,plugins,tabs,onActivity}:{onActivity?:(active:boolean)=>void;me:Me;path:string;go:(url:string)=>void;plugins:unknown;tabs?:PluginTab[]}){
  const assistant=me.setup?.assistant
  const fr=(assistant?.lang??me.language)!=='en',uiFr=me.language==='fr',admin=me.role==='admin',t=(en:string,frText:string)=>fr?frText:en,L=(s:Text)=>local(s,fr)
  const [data,set]=useState<Catalog>(),[offer,invite]=useState<Offer>(),[run,play]=useState<Run>(),[library,open]=useState(false),[inspect,pick]=useState(false),[query,search]=useState(''),[error,fail]=useState(''),[filter,show]=useState('all')
  const [stats,report]=useState<Record<string,{rate:number;exits:Record<string,number>}|null>>()
  const writes=useRef(Promise.resolve()),serial=useRef(0),busy=useRef(false),focus=useRef<HTMLElement|null>(null)
  const player=useRef<TourControls|null>(null),[live,setLive]=useState(false)
  busy.current=!!(run||offer||library||inspect)
  const title=t('Guided Tours','Visites guidées')
  function load(after?:(d:Catalog)=>void){
    const id=++serial.current
    writes.current.then(()=>api<Catalog>('/api/tours')).then(d=>{
      if(serial.current===id&&Array.isArray(d?.tours)){set(d);after?.(d)}
    }).catch(()=>{if(after)fail(t('Could not load tours. Close and try again.','Impossible de charger les visites. Fermez et réessayez.'))})
  }
  const route=(tour:Tour,d:Catalog)=>visitPath(tour.steps,admin,d.team,window.innerWidth<=899)
  function explain(id:string,catalog:Catalog){
    const token=++serial.current
    api<Tour>(`/api/tours?ui=highlight&q=${encodeURIComponent(id)}`).then(tour=>{
      if(token===serial.current)start({tour,highlight:true},'explore',catalog)
    }).catch(()=>{if(token===serial.current)fail(t('Control unavailable','Commande indisponible'))})
  }
  function start(o:Offer,mode:Mode,catalog=data,companion=false){
    if(o.tour.missingPlugins?.length){fail(t(`Missing or disabled plugins: ${o.tour.missingPlugins.join(', ')}. Re-sync this stack in Plugins → Stacks.`,`Extensions manquantes ou désactivées : ${o.tour.missingPlugins.join(', ')}. Resynchronisez ce pack dans Extensions → Packs.`));return}
    const steps=catalog?route(o.tour,catalog):[]
    if(!steps.length){fail(t('Lesson unavailable','Leçon indisponible'));return}
    fail('');invite(undefined);open(false);pick(false)
    play({...o,mode,steps,origin:location.pathname+location.search,instance:++serial.current,companion})
  }
  function launch(catalog:Catalog,tour:Tour,step:string|undefined,highlight:boolean){
    set(catalog);fail('')
    start({tour,step,highlight},highlight?'explore':'guide',catalog,true)
  }
  const runtime=useRef({admin,fr,player,serial,go,launch})
  useLayoutEffect(()=>{runtime.current={admin,fr,player,serial,go,launch}})
  useLayoutEffect(()=>bindTourTools(runtime),[me.id])
  useLayoutEffect(()=>{
    function voice(e:Event){
      const value=(e as CustomEvent).detail
      if(typeof value!=='boolean')return
      if(!value)serial.current++
      setLive(value)
    }
    function leave(){
      if(player.current?.tourId==='openbot.floating-voice')player.current.command('tour_stop')
    }
    window.addEventListener('ob-companion-live',voice)
    window.addEventListener('ob-companion-leave-demo',leave)
    return ()=>{
      window.removeEventListener('ob-companion-live',voice)
      window.removeEventListener('ob-companion-leave-demo',leave)
    }
  },[])
  function save(tour:Tour,progress:Progress){
    const key=keyOf(tour)
    set(prev=>prev&&({...prev,progress:{...prev.progress,[key]:progress}}))
    writes.current=writes.current.then(()=>post<void>({op:'progress',key,...progress})).catch(()=>fail(t('Could not save tour progress','Progression non enregistrée')))
  }
  const pending=useRef(new Map<string,string>()),shown=useRef(new Set<string>())
  const previousPath=useRef(path)
  function acknowledge(key:string){
    previousPath.current=path
    if(shown.current.has(key))return
    shown.current.add(key)
    writes.current=writes.current.then(()=>post<void>({op:'seen',key})).catch(()=>{})
  }
  function suggest(tour:Tour,key=keyOf(tour)){
    if(shown.current.has(key))return
    pending.current.set(key,tour.id)
    if(!busy.current){busy.current=true;invite({tour,automatic:key})}
  }
  useEffect(()=>{
    const key=offer?.automatic
    if(!key)return
    pending.current.delete(key)
    acknowledge(key)
  },[offer])
  useEffect(()=>{load()},[plugins])
  useEffect(()=>{
    if(!data||busy.current||live)return
    const setup=takeSetupChoice(me.id)
    const first=data.tours.find(x=>x.id==='openbot.discover')
    if(setup&&first){
      acknowledge('welcome')
      if(setup==='start')invite({tour:first})
      return
    }
    if(!data.auto){pending.current.clear();return}
    const eligible=(key:string)=>!data.seen.includes(key)&&!shown.current.has(key)
    for(const [key,id] of pending.current){
      const queued=data.tours.find(x=>x.id===id&&(key==='welcome'||keyOf(x)===key))
      if(queued&&!queued.missingPlugins?.length&&eligible(key)&&!data.progress[keyOf(queued)]&&route(queued,data).length){suggest(queued,key);return}
      pending.current.delete(key)
    }
    if(eligible('welcome')){
      const welcome=data.tours.find(x=>x.id===(data.fresh?'openbot.discover':'openbot.new'))
      if(welcome)suggest(welcome,'welcome')
      return
    }
    if(shown.current.size&&previousPath.current===path)return
    previousPath.current=path
    const match=data.tours.find(x=>eligible(keyOf(x))&&!data.progress[keyOf(x)]&&route(x,data).length&&(['install','update','welcome'].includes(x.trigger??'')||x.trigger==='first-open'&&path.startsWith(`/${x.plugin}:`)))
    if(match)suggest(match)
  },[data,path,!!(run||library||inspect||offer),live])
  useEffect(()=>{
    function request(e:Event){
      if(run)return
      const detail=(e as CustomEvent).detail
      if(detail?.highlight&&typeof detail.id==='string'&&detail.id.startsWith('target.')){
        load(d=>explain(detail.id.slice(7),d));return
      }
      pick(false);invite(undefined);open(true);search('');show('all')
      load(d=>{
      if(!detail?.id||detail.id==='library')return
        const tour=d.tours.find(x=>x.id===detail.id)
        if(!tour||!route(tour,d).length){fail(t('Lesson unavailable','Leçon indisponible'));return}
        if(tour.missingPlugins?.length){fail(t(`Missing or disabled plugins: ${tour.missingPlugins.join(', ')}. Re-sync this stack in Plugins → Stacks.`,`Extensions manquantes ou désactivées : ${tour.missingPlugins.join(', ')}. Resynchronisez ce pack dans Extensions → Packs.`));return}
        const o={tour,step:detail.step,thread:detail.thread,highlight:detail.highlight}
        if(o.highlight)start(o,'explore',d);else invite(o)
      })
    }
    function message(e:MessageEvent){
      if(!data||e.data?.source!=='open-bot-frame'||e.data.type!=='ob-tour-offer')return
      const owner=frames().find(f=>f.contentWindow===e.source&&f.getClientRects().length)?.dataset.tourFrame
      const tour=owner&&data.tours.find(x=>x.plugin===owner&&x.id===`plugin.${owner}.${e.data.id}`)
      if(!tour||!route(tour,data).length)return
      if(!e.data.automatic){if(!busy.current)invite({tour})}
      else if(data.auto&&tour.trigger==='feature'&&!data.seen.includes(keyOf(tour)))suggest(tour)
    }
    window.addEventListener('ob-tour',request);window.addEventListener('message',message)
    return ()=>{window.removeEventListener('ob-tour',request);window.removeEventListener('message',message)}
  },[run,data,fr])
  const close=useCallback(()=>{serial.current++;invite(undefined);open(false);pick(false);fail('')},[])
  useEffect(()=>{
    if(!inspect||!data)return
    document.body.classList.add('tour-inspect')
    const token=crypto.getRandomValues(new Uint32Array(4)).join('-')
    const notified=new Set<HTMLIFrameElement>()
    const activeFrames=()=>frames().filter(f=>f.closest('#ob-main')&&f.getClientRects().length)
    const sendInspect=(f:HTMLIFrameElement,active:boolean)=>
      f.contentWindow?.postMessage({source:'open-bot-shell',type:'ob-tour-inspect',active,token},'*')
    const syncFrames=(active:boolean)=>{
      if(!active){
        for(const f of new Set([...notified,...activeFrames()]))sendInspect(f,false)
        notified.clear()
        return
      }
      const current=new Set(activeFrames())
      for(const f of [...notified]){
        if(!current.has(f)){
          sendInspect(f,false)
          notified.delete(f)
        }
      }
      for(const f of current){
        sendInspect(f,true)
        notified.add(f)
      }
    }
    const resolveTarget=(target:string,owner?:string)=>{
      if(!target||target==='page'){fail(t('Select an outlined control','Choisissez une commande encadrée'));return}
      fail('')
      const candidates=(owner
        ? data!.tours.filter(tour=>tour.plugin===owner||tour.group==='personal'||tour.group==='stack')
        : data!.tours).filter(tour=>!tour.missingPlugins?.length)
      for(const tour of candidates){
        const step=route(tour,data!).find(s=>{
          if(s.target!==target&&!s.targets?.includes(target))return false
          if(owner){
            return s.page.startsWith(`/${owner}:`)&&matchesTourPage(s)
          }
          return !/^\/[a-z0-9-]+:/.test(s.page)&&matchesTourPage(s)
        })
        if(step){start({tour,step:step.id,highlight:true},'explore');return}
      }
      explain(owner?`plugin.${owner}.${target}`:target,data!)
    }
    function hit(e:MouseEvent){
      if(!(e.target instanceof Element)||e.target.closest('.ob-tour'))return
      e.preventDefault();e.stopImmediatePropagation()
      const target=e.target.closest<HTMLElement>('[data-ob-tour]')?.dataset.obTour??''
      resolveTarget(target)
    }
    function frameMessage(e:MessageEvent){
      const d=e.data
      if(d?.source!=='open-bot-frame'||d.token!==token)return
      if(d.type==='ob-tour-inspect-cancel'){
        const fromKnown=[...notified,...activeFrames()].some(f=>f.contentWindow===e.source)
        if(fromKnown)close()
        return
      }
      if(d.type!=='ob-tour-inspect-hit')return
      const frame=activeFrames().find(f=>f.contentWindow===e.source)
      if(!frame?.dataset.tourFrame)return
      resolveTarget(typeof d.target==='string'?d.target:'',frame.dataset.tourFrame)
    }
    syncFrames(true)
    const timer=setInterval(()=>syncFrames(true),250)
    window.addEventListener('click',hit,true)
    window.addEventListener('message',frameMessage)
    return ()=>{
      clearInterval(timer)
      syncFrames(false)
      window.removeEventListener('click',hit,true)
      window.removeEventListener('message',frameMessage)
      document.body.classList.remove('tour-inspect')
    }
  },[inspect,data,fr,admin,close])
  const active=busy.current
  useLayoutEffect(() => { onActivity?.(active) }, [active, onActivity])
  useEffect(()=>{
    if(!active)return
    focus.current=document.activeElement as HTMLElement
    const trigger=focus.current
    // A tour may remount Help. Restore after the nested dialog has cleaned up.
    const fromHelp=trigger?.matches('.tour-entry')
    return ()=>{requestAnimationFrame(()=>{
      if(busy.current)return
      if(fromHelp)document.querySelector<HTMLElement>('.tour-entry')?.focus()
      else if(trigger?.isConnected)trigger.focus()
    })}
  },[active])
  const dialog=useRef<HTMLElement>(null)
  useOverlayA11y(!!(library||offer),close,dialog,true,{backName:'tours',backEnabled:false})
  useEffect(()=>{
    if(run||!active)return
    const key=(e:KeyboardEvent)=>{
      if(e.key!=='Escape'||e.isComposing||document.querySelector('dialog[open]'))return
      e.stopImmediatePropagation();e.preventDefault()
      if(offer&&library){invite(undefined);requestAnimationFrame(()=>dialog.current?.querySelector('input')?.focus())}
      else if(library&&query){search('');dialog.current?.querySelector('input')?.focus()}
      else close()
    }
    window.addEventListener('keydown',key,true)
    return ()=>window.removeEventListener('keydown',key,true)
  },[run,active,offer,library,query,close])
  useEffect(()=>{if(dialog.current)dialog.current.scrollTop=0},[offer,query,filter])
  if(!active&&!error)return null
  const end=(done:boolean)=>{
    if(!run)return
    serial.current++
    play(undefined)
    if(run.thread)void api(`/api/thread-queue/${encodeURIComponent(run.thread)}`,{method:'POST',body:JSON.stringify({text:`[tour: ${run.tour.id}] ${done?'completed':'ended early'}`,files:[]})}).catch(e=>fail(String(e)))
    if(!done&&!run.highlight)go(run.origin)
    else if(done&&run.tour.finish)go(run.tour.finish)
    if(done&&run.tour.steps.at(-1)?.target==='library'){open(true);search('');show('all')}
  }
  const modes={
    show:[t('Watch a demo','Voir une démo'),t('Plays automatically. Nothing is saved.','Lecture automatique, sans enregistrer.')],
    guide:[t('Guide me','Me guider'),t('Practice step by step. Actions are real.','Pas à pas. Vos actions sont réelles.')],
    explore:[t('Explore freely','Explorer librement'),t('Tips follow you. Changes are real.','Conseils au fil des pages. Modifications réelles.')]
  }
  const count=(n:number)=>`${n} ${t('step','étape')}${n>1?'s':''}`
  const overview=(steps:Step[])=>`${count(steps.length)} · ≈ ${Math.ceil(steps.reduce((sum,s)=>sum+(s.ms??Math.max(7500,L(s.description).length*85)),0)/60000)} min ${t('demo','de démo')}`
  const offered=offer&&data?route(offer.tour,data):[]
  const offeredMultiPage=new Set(offered.map(s=>tourPageKey(s.page))).size>1
  const guidedOnly=(offer?.tour.group==='personal'||offer?.tour.group==='stack')&&offered.some(step=>{
    const control=dashboardMap.get(step.target??'')
    return step.page.includes(':')||control?.requires?.length&&!control.open||control&&control.risk!=='none'
  })
  const startAt=offered.find(s=>s.id===offer?.step)
  const q=normalizeSearchText(query.trim())
  function match(text:string){
    const i=normalizeSearchText(text).indexOf(q)
    return !q||i<0?text:<>{text.slice(0,i)}<mark>{text.slice(i,i+q.length)}</mark>{text.slice(i+q.length)}</>
  }
  const results=data?.tours.flatMap(tour=>{
    const p=data.progress[keyOf(tour)],steps=route(tour,data)
    if(!steps.length||filter==='completed'&&p?.status!=='completed'||filter==='active'&&(!p||p.status==='completed'))return []
    const hits=q?steps.filter(s=>normalizeSearchText(`${L(s.title)} ${tourText(L(s.description))}`).includes(q)):[]
    return hits.length||normalizeSearchText(`${L(tour.title)} ${tour.plugin??''} ${tour.stack??''} ${L(groups[tour.group]??tour.group)}`).includes(q)?[{tour,hits,p,steps}]:[]
  })??[]
  const inspectButton=<button onClick={()=>{open(false);pick(true)}}>{t('What is this?','À quoi ça sert ?')}</button>
  return createPortal(<div className="ob-tour" lang={fr?'fr':'en'}>
    {error&&<button className="tour-error" role="alert" onClick={()=>fail('')}>{error} ×</button>}
    {run&&data?<Player key={run.instance} {...run} tabs={tabs} uiFr={uiFr} pluginControls={data.pluginControls} controls={player} live={live} assistant={assistant} guide={guideName(assistant?.guide,assistant?.variant)} fr={fr} go={go} end={end} save={save} browse={()=>{serial.current++;play(undefined);open(true)}}/>:
    inspect?<button className="tour-pick" onClick={close}>{t('Pick an outlined control','Choisissez une commande encadrée')} ×</button>:
    (library||offer)&&<div className="tour-shade"><section ref={dialog} role="dialog" aria-modal="true" aria-label={title} className={`tour-panel${q&&!offer?' tour-searching':''}`}>
      <header><b><svg aria-hidden="true" viewBox="0 0 24 24"><path d={modeIcons.explore}/></svg>{title}</b><button onClick={close} aria-label={t('Close','Fermer')}>×</button></header>
      {offer&&data?<><h2>{L(offer.tour.title)}</h2>
      {startAt&&<strong>{t('Start at step','Commencer à l’étape')} {offered.indexOf(startAt)+1} · {L(startAt.title)}</strong>}
      <details className="tour-itinerary"><summary>{overview(offered)}</summary><ol>{offered.map(s=>{
        const stepOwner=offer.tour.plugin??((offer.tour.group==='personal'||offer.tour.group==='stack')?/^\/([a-z0-9-]+):/.exec(s.page)?.[1]:undefined)
        const pageName=offeredMultiPage?resolveTourLocation(s.page,fr,{tabs,appOwner:stepOwner,uiFr}).pageLabel:''
        return <li key={s.id}>{L(s.title)}{pageName&&<small className="tour-itinerary-page"> · {pageName}</small>}</li>
      })}</ol></details>
      {offer.thread&&<p>{t('Your chat will receive a message when you finish or leave.','Votre conversation recevra un message à la fin ou à l’arrêt de la visite.')}</p>}
      <div className="tour-choices">{(Object.keys(modes) as Mode[]).filter(mode=>guidedOnly?mode==='guide':offer.tour.id!=='openbot.floating-voice'||mode!=='explore').map(mode=><button key={mode} autoFocus={guidedOnly||mode==='show'} className={guidedOnly||mode==='show'?'primary':''} onClick={()=>start(offer,mode)}>
        <svg aria-hidden="true" viewBox="0 0 24 24"><path d={modeIcons[mode]}/></svg>
        <strong>{modes[mode][0]}</strong><span>{offer.tour.id==='openbot.floating-voice'&&mode==='guide'?t('Try the orb with sample data.','Essayez la bulle avec des exemples.'):modes[mode][1]}</span>
      </button>)}</div>
      <footer><button onClick={()=>{invite(undefined);open(true)}}>{t('All tours','Toutes les visites')}</button><button onClick={close}>{t('Maybe later','Plus tard')}</button></footer></>:<>
      <input aria-label={t('Search tours','Chercher une visite')} type="search" autoComplete="off" placeholder={t('What would you like to do?','Que voulez-vous faire ?')} value={query} onChange={e=>search(e.target.value)}/>
      <footer className="tour-filters"><select value={filter} onChange={e=>show(e.target.value)} aria-label={t('Filter by progress','Filtrer par progression')}><option value="all">{t('All tours','Toutes')}</option><option value="active">{t('In progress','En cours')}</option><option value="completed">{t('Completed','Terminées')}</option></select>
        {q?<small role="status">{results.length} {t('tour','visite')}{results.length!==1?'s':''}</small>:inspectButton}
      </footer>
      {!results.length&&<p role="status">{data?<button onClick={()=>{search('');show('all')}}>{t('No matches. Show all tours','Aucun résultat. Voir toutes les visites')}</button>:!error&&t('Loading tours…','Chargement des visites…')}</p>}
      {Object.entries(groups).map(([group,label])=>{
        const items=results.filter(x=>x.tour.group===group)
        return items.length?<section key={group}><h3 className={q?'tour-sr':''}>{L(label)}</h3>{items.map(({tour,hits,p,steps})=>{
          const summary=stats?.[tour.id]
          const position=resumeIndex(tour.steps,steps,p?.step)
          const blockedByMissing=Boolean(tour.missingPlugins&&tour.missingPlugins.length>0)
          return <article key={tour.id}><footer><button className="tour-topic" disabled={blockedByMissing} onClick={()=>invite({tour})}><strong>{(tour.plugin||tour.stack)&&`${tour.plugin??tour.stack} · `}{match(L(tour.title))}</strong>{!blockedByMissing&&(!hits.length||p?.status==='completed')&&<small>{p?.status==='completed'?t('✓ Completed · Replay','✓ Terminée · Rejouer'):overview(steps)}</small>}
          {blockedByMissing&&<small>{t(`Missing or disabled plugins: ${tour.missingPlugins!.join(', ')}`,`Extensions manquantes ou désactivées : ${tour.missingPlugins!.join(', ')}`)}</small>}
          {!blockedByMissing&&p&&p.status!=='completed'&&<small>{p.step===steps[position].id?t('Continue at','Reprendre à'):t('Nearest available step','Étape disponible la plus proche')} {position+1} · {L(steps[position].title)}</small>}</button>
          {blockedByMissing&&<button onClick={()=>{close();go('/config/plugins?tab=stacks')}}>{t('Re-sync stack','Resynchroniser')}</button>}
          {!blockedByMissing&&p&&p.status!=='completed'&&<button onClick={()=>start({tour,step:p.step},p.mode)}>{t('Resume','Reprendre')}</button>}
          {(group==='personal'||group==='org'&&admin)&&<button onClick={()=>{if(confirm(t('Remove tour?','Supprimer la visite ?')))void post({op:'remove',key:keyOf(tour)}).then(()=>load()).catch(e=>fail(String(e)))}}>{t('Remove','Supprimer')}</button>}</footer>
          {summary&&<small>{summary.rate}% · {t('Exits','Sorties')} {Object.entries(summary.exits).map(([id,n])=>`${id}: ${n}`).join(', ')}</small>}
          {!blockedByMissing&&hits.map(s=><button className="tour-hit" key={s.id} onClick={()=>invite({tour,step:s.id})}><strong>{t('Step','Étape')} {steps.indexOf(s)+1} · {match(L(s.title))}</strong><small>{match(tourText(L(s.description)))}</small></button>)}</article>
        })}</section>:null
      })}
      {!q&&data&&<label className="tour-preference"><input type="checkbox" checked={data.auto} onChange={()=>void post({op:'auto',auto:!data.auto}).then(()=>load()).catch(()=>fail(t('Could not save this choice. Try again.','Choix non enregistré. Réessayez.')))}/> {t('Suggest tours automatically','Proposer des visites automatiquement')}</label>}
      {!q&&admin&&<details><summary>{t('Organization and analytics','Organisation et statistiques')}</summary>
        <button onClick={()=>void api<NonNullable<typeof stats>>('/api/tours?stats').then(report).catch(e=>fail(String(e)))}>{t('Show completion rates','Afficher les taux de réussite')}</button>
        {stats&&<p>{t('Small groups are hidden.','Les petits groupes sont masqués.')}</p>}
        <form onSubmit={e=>{e.preventDefault();try{const tour=JSON.parse(String(new FormData(e.currentTarget).get('tour')));void post({op:'org',tour}).then(()=>load()).catch(e=>fail(String(e)))}catch(e){fail(String(e))}}}>
        <textarea rows={6} aria-label="JSON" name="tour" defaultValue={JSON.stringify({id:'welcome',version:1,title:t('Welcome','Bienvenue'),trigger:'welcome',steps:[{id:'start',page:'/',title:'Open-bot',description:t('Start here','Commencez ici')}]},null,2)}/><button>{t('Publish organization tour','Publier la visite pour tous')}</button></form></details>}
      </>}
    </section></div>}
  </div>,document.body)
}
