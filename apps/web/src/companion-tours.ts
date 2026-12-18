import {flushSync} from 'react-dom'
import {local,pages,type Catalog,type Step,type Tour} from '../../../packages/plugin-kit/src/tours'
import {dashboardMap,type DashboardControl} from '../../../packages/plugin-kit/src/tour-map'
import {api} from './api'
import {normalizeSearchText} from './search'
import {matchesTourPage,visitPath} from './tour-targets'
import {tourText} from './tour-text'
import {isBlockedRoute} from './ui-control/guardrails'

type Command='tour_next'|'tour_previous'|'tour_pause'|'tour_resume'|'tour_stop'
export type TourControls={
  tourId:string;stepId:string;paused:boolean;visible:boolean;missing:boolean
  command:(name:Command)=>boolean
}
type Runtime={
  admin:boolean;fr:boolean;player:{current:TourControls|null};serial:{current:number}
  go:(path:string)=>void
  launch:(catalog:Catalog,tour:Tour,step:string|undefined,highlight:boolean)=>void
}

// Only the mounted dashboard owns commands. Never broadcast a command or
// resolve a request from a public lifecycle event (even for the same tour ID).
let dashboard:{current:Runtime}|undefined
export function bindTourTools(owner:{current:Runtime}){
  dashboard=owner
  return ()=>{
    owner.current.serial.current++
    if(dashboard===owner)dashboard=undefined
  }
}

function allowed(path:string,admin:boolean){
  if(path==='/admin'||path==='/admin?tab=team')return admin
  return pages.includes(path)
}

function safeLesson(tour:Tour,steps:Step[],admin:boolean){
  if(tour.missingPlugins&&tour.missingPlugins.length>0)return false
  // Only the catalog may supply a plugin route; never accept one from navigate.
  const app=/^\/([a-z0-9][a-z0-9-]{1,62}):[a-z0-9][a-z0-9_-]{0,63}(?:\?obpath=(?:%2F[\w-]+)+)?$/
  return steps.length>0&&(!tour.finish||allowed(tour.finish,admin))&&steps.every(s=>{
    if(s.split&&!allowed(s.split,admin))return false
    if(allowed(s.page,admin))return true
    const owner=app.exec(s.page)?.[1]
    return !!owner&&(tour.plugin===owner||tour.group==='personal'||tour.group==='stack')
  })
}

function context({admin,fr,player}:Runtime){
  const path=location.pathname
  const page=allowed(path,admin)?path==='/automations'&&matchesTourPage({page:'/automations?job=new'})?'/automations?job=new':path:null
  const targets=new Set<string>()
  if(page)for(const el of document.querySelectorAll<HTMLElement>('[data-ob-tour]')){
    const id=el.dataset.obTour,control=id&&dashboardMap.get(id)
    if(!id||!control||control.permission==='admin'&&!admin||!control.global&&!matchesTourPage(control))continue
    if(el.closest('#ob-main-2,.ob-tour,[hidden],[inert],[aria-hidden="true"],[data-tour-owner]'))continue
    if(id.startsWith('job.')&&document.getElementById('ob-main-2')&&!el.closest('#ob-main'))continue
    const r=el.getBoundingClientRect()
    if(r.width&&r.height&&r.bottom>0&&r.right>0&&r.top<innerHeight&&r.left<innerWidth&&
      (el.checkVisibility?.({opacityProperty:true,visibilityProperty:true})??getComputedStyle(el).visibility!=='hidden'))targets.add(id)
  }
  const active=player.current
  const tour=active&&{tourId:active.tourId,stepId:active.stepId,paused:active.paused,visible:active.visible,missing:active.missing}
  return {ok:true,page,language:fr?'fr':'en',layout:innerWidth<=899?'mobile':'desktop',targets:[...targets],tour}
}

const failure=(error:string)=>({ok:false,error})
const identifier=(id:unknown):id is string=>typeof id==='string'&&id.length<=256&&/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(id)

export async function tourTool(name:string,args:Record<string,unknown>,signal:AbortSignal):Promise<unknown>{
  const owner=dashboard
  if(signal.aborted)return failure('cancelled')
  if(!owner)return failure('dashboard_unavailable')
  const {player,serial,admin,fr,go}=owner.current
  const active=player.current
  if(name==='dashboard_context')return context(owner.current)
  if(name==='dashboard_navigate'){
    const path=args.path
    if(typeof path!=='string'||!allowed(path,admin)||isBlockedRoute(path))return failure('invalid_route')
    serial.current++
    if(active&&!active.paused)return failure('pause_or_stop_tour_first')
    const result:unknown=go(path)
    return result!==false&&location.pathname+location.search===path?{ok:true,page:path}:failure('navigation_blocked')
  }
  if(name==='tour_next'||name==='tour_previous'||name==='tour_pause'||name==='tour_resume'||name==='tour_stop'){
    if(name==='tour_stop')serial.current++
    if(!active)return failure('no_active_tour')
    if(args.id!==undefined&&args.id!==active.tourId||args.step!==undefined&&args.step!==active.stepId)return failure('tour_changed')
    if(!flushSync(()=>active.command(name)))return failure('command_unavailable')
    return {ok:true,tour:context(owner.current).tour}
  }
  const highlight=name==='dashboard_highlight',search=name==='tour_search'
  if(!search&&!highlight&&name!=='tour_start')return failure('unknown_tool')
  const query=search?args.query:highlight?args.target:args.id
  if(typeof query!=='string'||!query.trim()||query.length>1024||!search&&!identifier(query))return failure('invalid_query')
  const step=name==='tour_start'?args.step:undefined
  if(step!==undefined&&!identifier(step))return failure('invalid_step')
  if(!search&&active&&!active.tourId.startsWith('target.'))return failure('tour_active')
  const token=search?undefined:++serial.current
  const init:RequestInit={signal,cache:'no-store',referrerPolicy:'no-referrer'}
  const ui=`/api/tours?ui=${search?'search':'highlight'}&q=${encodeURIComponent(query)}`
  try{
    const [catalog,result]=await Promise.all([
      api<Catalog>('/api/tours',init),
      search?api<(DashboardControl&{id:string})[]>(ui,init):highlight?api<Tour>(ui,init):undefined,
    ])
    if(signal.aborted||dashboard!==owner||owner.current.admin!==admin||token!==undefined&&token!==serial.current)return failure('cancelled')
    const route=(tour:Tour)=>visitPath(tour.steps,admin,catalog.team,innerWidth<=899)
    if(search&&Array.isArray(result)){
      const q=normalizeSearchText(query.trim())
      const targets=result.slice(0,12).map(({id,page,purpose,risk})=>({id,page,purpose,risk}))
      const tours=catalog.tours.flatMap(t=>{
        const steps=route(t)
        if(!safeLesson(t,steps,admin))return []
        const title=local(t.title,fr)
        const hits=steps.filter(s=>normalizeSearchText(`${s.id} ${local(s.title,fr)} ${tourText(local(s.description,fr))}`).includes(q))
        if(!hits.length&&!normalizeSearchText(`${t.id} ${title}`).includes(q))return []
        return [{id:t.id,title,steps:hits.slice(0,5).map(s=>({id:s.id,title:local(s.title,fr)}))}]
      }).slice(0,12)
      return {ok:true,targets,tours}
    }
    const tour=highlight?result:catalog.tours.find(t=>t.id===query)
    if(!tour||Array.isArray(tour)||tour.id!==(highlight?`target.${query}`:query))return failure('tour_unavailable')
    const steps=route(tour)
    if(!safeLesson(tour,steps,admin))return failure('tour_unavailable')
    if(step!==undefined&&!steps.some(s=>s.id===step))return failure('invalid_step')
    flushSync(()=>{
      player.current?.command('tour_stop')
      owner.current.launch(catalog,tour,step,highlight)
    })
    const started=owner.current.player.current
    return started?.tourId===tour.id?{ok:true,tourId:started.tourId,stepId:started.stepId,visible:started.visible}:failure('start_failed')
  }catch{return failure(signal.aborted?'cancelled':'catalog_unavailable')}
}
