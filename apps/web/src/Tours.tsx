import {useState,useEffect,useRef} from 'react'
import {createPortal} from 'react-dom'
import {api,type Me} from './api'
import {local,keyOf,type Catalog,type Tour,type Progress,type Step,type Text} from '../../../packages/plugin-kit/src/tours'
import {frames,visitPath} from './tour-targets'
import {Player} from './TourPlayer'
import {useOverlayA11y} from './dialog-a11y'
import {normalizeSearchText} from './search'
import './tours.css'

type Mode=Progress['mode']
type Offer={tour:Tour;step?:string;thread?:string;highlight?:boolean}
type Run=Offer&{mode:Mode;origin:string}
const groups:Record<string,Text>={start:{en:'Getting started',fr:'Premiers pas'},agents:'Agents',work:{en:'Workflows',fr:'Flux de travail'},creative:{en:'Creative tools',fr:'Création'},plugins:{en:'Plugins',fr:'Extensions'},advanced:{en:'Advanced',fr:'Avancé'},admin:'Administration',new:{en:'What’s new',fr:'Nouveautés'},org:'Organisation',personal:{en:'My tours',fr:'Mes visites'}}
export const post=<T=unknown>(body:object,signal?:AbortSignal)=>api<T>('/api/tours',{method:'POST',body:JSON.stringify(body),signal})
export function Tours({me,path,go,plugins}:{me:Me;path:string;go:(url:string)=>void;plugins:unknown}){
  const fr=me.language!=='en',admin=me.role==='admin',t=(en:string,frText:string)=>fr?frText:en,L=(s:Text)=>local(s,fr)
  const [data,set]=useState<Catalog>(),[offer,invite]=useState<Offer>(),[run,play]=useState<Run>(),[library,open]=useState(false),[inspect,pick]=useState(false),[query,search]=useState(''),[error,fail]=useState(''),[filter,show]=useState('all')
  const [stats,report]=useState<Record<string,{rate:number;exits:Record<string,number>}|null>>()
  const writes=useRef(Promise.resolve()),serial=useRef(0),busy=useRef(false),focus=useRef<HTMLElement|null>(null)
  busy.current=!!(run||offer||library||inspect)
  const title=t('Guided Tours','Visites guidées')
  function load(after?:(d:Catalog)=>void){
    const id=++serial.current
    writes.current.then(()=>api<Catalog>('/api/tours')).then(d=>{
      if(serial.current===id&&Array.isArray(d?.tours)){set(d);after?.(d)}
    }).catch(()=>{if(after)fail(t('Could not load tours. Close and try again.','Impossible de charger les visites. Fermez et réessayez.'))})
  }
  const route=(tour:Tour,d:Catalog)=>visitPath(tour.steps,admin,d.team,window.innerWidth<=899)
  function start(o:Offer,mode:Mode){
    invite(undefined);open(false);pick(false)
    play({...o,mode,origin:location.pathname+location.search})
  }
  function save(tour:Tour,progress:Progress){
    const key=keyOf(tour)
    set(prev=>prev&&({...prev,progress:{...prev.progress,[key]:progress}}))
    writes.current=writes.current.then(()=>post<void>({op:'progress',key,...progress})).catch(()=>fail(t('Could not save tour progress','Progression non enregistrée')))
  }
  function suggest(tour:Tour,key=keyOf(tour)){
    if(busy.current)return
    void post<{claimed:boolean}>({op:'seen',key}).then(r=>{
      set(prev=>prev&&({...prev,seen:[...prev.seen,key]}))
      if(r.claimed&&!busy.current)invite({tour})
    }).catch(()=>{})
  }
  useEffect(()=>{load()},[plugins])
  useEffect(()=>{
    if(!data||busy.current)return
    const key=`tour-setup:${me.id}`
    let setup:string|null=null
    try{setup=sessionStorage.getItem(key);sessionStorage.removeItem(key)}catch{}
    const first=data.tours.find(x=>x.id==='openbot.discover')
    if(setup&&first){
      set({...data,seen:[...data.seen,'welcome']})
      void post({op:'seen',key:'welcome'}).catch(()=>{})
      if(setup==='start')invite({tour:first})
      return
    }
    if(!data.auto)return
    if(!data.seen.includes('welcome')){
      const welcome=data.tours.find(x=>x.id===(data.fresh?'openbot.discover':'openbot.new'))
      if(welcome)suggest(welcome,'welcome')
      return
    }
    const match=data.tours.find(x=>!data.seen.includes(keyOf(x))&&!data.progress[keyOf(x)]&&route(x,data).length&&(['install','update','welcome'].includes(x.trigger??'')||x.trigger==='first-open'&&path.startsWith(`/${x.plugin}:`)))
    if(match)suggest(match)
  },[data,path])
  useEffect(()=>{
    function request(e:Event){
      if(run)return
      const detail=(e as CustomEvent).detail
      pick(false);invite(undefined);open(true);search('');show('all')
      load(d=>{
      if(!detail?.id||detail.id==='library')return
        const tour=d.tours.find(x=>x.id===detail.id)
        if(!tour||!route(tour,d).length){fail(t('Lesson unavailable','Leçon indisponible'));return}
        const o={tour,step:detail.step,thread:detail.thread,highlight:detail.highlight}
        if(o.highlight)start(o,'explore');else invite(o)
      })
    }
    function message(e:MessageEvent){
      if(!data||busy.current||e.data?.source!=='open-bot-frame'||e.data.type!=='ob-tour-offer')return
      const owner=frames().find(f=>f.contentWindow===e.source&&f.getClientRects().length)?.dataset.tourFrame
      const tour=owner&&data.tours.find(x=>x.plugin===owner&&x.id===`plugin.${owner}.${e.data.id}`)
      if(!tour||!route(tour,data).length)return
      if(!e.data.automatic)invite({tour})
      else if(data.auto&&tour.trigger==='feature'&&!data.seen.includes(keyOf(tour)))suggest(tour)
    }
    window.addEventListener('ob-tour',request);window.addEventListener('message',message)
    return ()=>{window.removeEventListener('ob-tour',request);window.removeEventListener('message',message)}
  },[run,data,fr])
  useEffect(()=>{
    if(!inspect||!data)return
    document.body.classList.add('tour-inspect')
    function hit(e:MouseEvent){
      if(!(e.target instanceof Element)||e.target.closest('.ob-tour'))return
      e.preventDefault();e.stopImmediatePropagation()
      const target=e.target.closest<HTMLElement>('[data-ob-tour]')?.dataset.obTour
      for(const tour of data!.tours){
        const step=route(tour,data!).find(s=>s.target===target&&s.page.split('?')[0]===location.pathname)
        if(step){start({tour,step:step.id,highlight:true},'explore');return}
      }
      fail(t('Select an outlined control','Choisissez une commande encadrée'))
    }
    window.addEventListener('click',hit,true)
    return ()=>{window.removeEventListener('click',hit,true);document.body.classList.remove('tour-inspect')}
  },[inspect,data])
  const active=busy.current
  useEffect(()=>{
    if(!active)return
    focus.current=document.activeElement as HTMLElement
    return ()=>focus.current?.focus?.()
  },[active])
  function close(){serial.current++;invite(undefined);open(false);pick(false);fail('')}
  const dialog=useRef<HTMLElement>(null)
  useOverlayA11y(!!(library||offer),close,dialog,false,{backName:'tours',backEnabled:false})
  useEffect(()=>{
    if(run||!active)return
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape'){e.stopImmediatePropagation();close()}}
    window.addEventListener('keydown',key,true)
    return ()=>window.removeEventListener('keydown',key,true)
  },[run,active])
  useEffect(()=>{if(dialog.current)dialog.current.scrollTop=0},[offer])
  if(!active&&!error)return null
  const end=(done:boolean)=>{
    if(!run)return
    play(undefined)
    if(run.thread)void api(`/api/thread-queue/${encodeURIComponent(run.thread)}`,{method:'POST',body:JSON.stringify({text:`[tour: ${run.tour.id}] ${done?'completed':'ended early'}`,files:[]})}).catch(e=>fail(String(e)))
    if(!done&&!run.highlight)go(run.origin)
    else if(done&&run.tour.finish)go(run.tour.finish)
    if(done&&run.tour.steps.at(-1)?.target==='library'){open(true);search('');show('all')}
  }
  const modes={
    show:[t('Watch a demo','Voir une démo'),t('The pages turn automatically. Nothing to fill in or save.','Les pages défilent automatiquement. Rien à remplir ni à enregistrer.')],
    guide:[t('Guide me step by step','Me guider étape par étape'),t('Go at your own pace. Anything you send or save is real.','Avancez à votre rythme. Vos envois et vos modifications sont réels.')],
    explore:[t('Explore on my own','Explorer librement'),t('Move around freely with tips. Changes you make are real.','Parcourez les pages avec des conseils. Vos modifications sont réelles.')]
  }
  const count=(n:number)=>`${n} ${t('step','étape')}${n>1?'s':''}`
  const q=normalizeSearchText(query.trim())
  const results=data?.tours.flatMap(tour=>{
    const p=data.progress[keyOf(tour)],steps=route(tour,data)
    if(!steps.length||filter==='completed'&&p?.status!=='completed'||filter==='active'&&(!p||p.status==='completed'))return []
    const hits=q?steps.filter(s=>normalizeSearchText(`${L(s.title)} ${L(s.description)}`).includes(q)):[]
    return hits.length||normalizeSearchText(`${L(tour.title)} ${tour.plugin??''} ${L(groups[tour.group])}`).includes(q)?[{tour,hits,p}]:[]
  })??[]
  const inspectButton=<button onClick={()=>{open(false);pick(true)}}>{t('What is this?','À quoi ça sert ?')}</button>
  return createPortal(<div className="ob-tour" lang={fr?'fr':'en'}>
    {error&&<button className="tour-error" role="alert" onClick={()=>fail('')}>{error} ×</button>}
    {run&&data?<Player {...run} steps={route(run.tour,data)} fr={fr} go={go} end={end} save={save} browse={()=>{play(undefined);open(true)}}/>:
    inspect?<button className="tour-pick" onClick={close}>{t('Pick an outlined control','Choisissez une commande encadrée')} ×</button>:
    (library||offer)&&<div className="tour-shade"><section ref={dialog} role="dialog" aria-modal="true" aria-label={title} className="tour-panel">
      <header><b>✧ {title}</b><button onClick={close} aria-label={t('Close','Fermer')}>×</button></header>
      {offer&&data?<><small>{offer.tour.plugin||L(groups[offer.tour.group])} · {count(route(offer.tour,data).length)}</small><h2>{L(offer.tour.title)}</h2>
      <p>{offer.tour.id==='openbot.discover'?t('New here? Watch how to start a chat, plan a weekly task and find your files.','Première visite ? Découvrez comment écrire un message, planifier une tâche et retrouver vos fichiers.'):t('How would you like to learn?','Comment souhaitez-vous commencer ?')}</p>
      {offer.thread&&<p>{t('Your chat will receive a message when you finish or leave.','Votre conversation recevra un message à la fin ou à l’arrêt de la visite.')}</p>}
      <div className="tour-choices">{(Object.keys(modes) as Mode[]).map(mode=><button key={mode} autoFocus={mode==='show'} className={mode==='show'?'primary':''} onClick={()=>start(offer,mode)}><strong>{modes[mode][0]}</strong><span>{modes[mode][1]}</span></button>)}</div>
      <footer><button onClick={()=>{invite(undefined);open(true)}}>{t('All tours','Toutes les visites')}</button><button onClick={close}>{t('Maybe later','Plus tard')}</button></footer></>:<>
      <p>{t('New here? Start with Discover Open-bot. You can stop and come back anytime.','Première visite ? Commencez par Découvrir Open-bot. Vous pouvez arrêter et reprendre à tout moment.')}</p>
      <input aria-label={t('Search tours','Chercher une visite')} type="search" placeholder={t('What would you like to do?','Que voulez-vous faire ?')} value={query} onChange={e=>search(e.target.value)}/>
      <footer><select value={filter} onChange={e=>show(e.target.value)} aria-label={title}><option value="all">{t('All tours','Toutes les visites')}</option><option value="active">{t('In progress','En cours')}</option><option value="completed">{t('Completed','Terminées')}</option></select>{inspectButton}</footer>
      {!results.length&&<p role="status">{data?<button onClick={()=>{search('');show('all')}}>{t('No matches. Show all tours','Aucun résultat. Voir toutes les visites')}</button>:!error&&t('Loading tours…','Chargement des visites…')}</p>}
      {Object.entries(groups).map(([group,label])=>{
        const items=results.filter(x=>x.tour.group===group)
        return items.length?<section key={group}><h3>{L(label)}</h3>{items.map(({tour,hits,p})=>{
          const summary=stats?.[tour.id]
          return <article key={tour.id}><footer><button className="tour-topic" onClick={()=>invite({tour})}><strong>{tour.plugin&&`${tour.plugin} · `}{L(tour.title)}</strong><small>{p?.status==='completed'?t('✓ Completed · Replay','✓ Terminée · Rejouer'):count(route(tour,data!).length)}</small></button>
          {p&&p.status!=='completed'&&<button onClick={()=>start({tour,step:p.step},p.mode)}>{t('Resume','Reprendre')}</button>}
          {(group==='personal'||group==='org'&&admin)&&<button onClick={()=>{if(confirm(t('Remove tour?','Supprimer la visite ?')))void post({op:'remove',key:keyOf(tour)}).then(()=>load()).catch(e=>fail(String(e)))}}>{t('Remove','Supprimer')}</button>}</footer>
          {summary&&<small>{summary.rate}% · {t('Exits','Sorties')} {Object.entries(summary.exits).map(([id,n])=>`${id}: ${n}`).join(', ')}</small>}
          {hits.map(s=><button key={s.id} onClick={()=>invite({tour,step:s.id})}>↳ {L(s.title)}</button>)}</article>
        })}</section>:null
      })}
      {data&&<label><input type="checkbox" checked={data.auto} onChange={()=>void post({op:'auto',auto:!data.auto}).then(()=>load()).catch(()=>fail(t('Could not save this choice. Try again.','Choix non enregistré. Réessayez.')))}/> {t('Suggest tours automatically','Proposer des visites automatiquement')}</label>}
      {admin&&<details><summary>{t('Organization and analytics','Organisation et statistiques')}</summary>
        <button onClick={()=>void api<NonNullable<typeof stats>>('/api/tours?stats').then(report).catch(e=>fail(String(e)))}>{t('Show completion rates','Afficher les taux de réussite')}</button>
        {stats&&<p>{t('Small groups are hidden.','Les petits groupes sont masqués.')}</p>}
        <form onSubmit={e=>{e.preventDefault();try{const tour=JSON.parse(String(new FormData(e.currentTarget).get('tour')));void post({op:'org',tour}).then(()=>load()).catch(e=>fail(String(e)))}catch(e){fail(String(e))}}}>
        <textarea rows={6} aria-label="JSON" name="tour" defaultValue={JSON.stringify({id:'welcome',version:1,title:t('Welcome','Bienvenue'),trigger:'welcome',steps:[{id:'start',page:'/',title:'Open-bot',description:t('Start here','Commencez ici')}]},null,2)}/><button>{t('Publish organization tour','Publier la visite pour tous')}</button></form></details>}
      </>}
    </section></div>}
  </div>,document.body)
}
