import { useDashboardText } from './dashboard-language'
import { coordinatedCapture } from "./dashboard-microphone"
import {useEffect,useLayoutEffect,useRef,useState} from 'react'
import Markdown from 'react-markdown'
import type {GuideChoice} from '../../../packages/ai/src/guide-names'
import {dashboardMap} from '../../../packages/plugin-kit/src/tour-map'
import {keyOf,local,type PluginControlMeta, type Progress,type Step,type Tour} from '../../../packages/plugin-kit/src/tours'
import AgentOrb from './AgentOrb'
import {api} from './api'
import type {TourControls} from './companion-tours'
import type {PluginTab} from './plugin-tabs'
import {AmbientBed} from './setup-ambient'
import {buildSplitUrl} from './split'
import {TourVoice} from './TourVoice'
import {computeTourLayout,easeTourSlide,lerpBox,TOUR_DEFAULT_CARD_HEIGHT,TOUR_DESKTOP_CARD_WIDTH,TOUR_WIDE_BREAKPOINT,type TourLayout} from './tour-layout'
import {findNavLandmarks,formatGloss,formatTrail,formatTrailSegment,type NavLandmarks,resolveTourLocation,scrollNavSubIntoView,tourPageKey,type TourTrailSegment} from './tour-location'
import {automationGroup,type Box, cycleFocus,matchesTourPage,prerequisiteIndex,resumeIndex,watchTargets} from './tour-targets'
import {tourText} from './tour-text'

type Props={tour:Tour;steps:Step[];step?:string;origin?:string;tabs?:PluginTab[];uiFr?:boolean;mode:Progress['mode'];fr:boolean;highlight?:boolean;pluginControls?:Record<string,PluginControlMeta>;go:(s:string)=>void;end:(done:boolean)=>void;browse:()=>void;save:(t:Tour,p:Progress)=>void}
type CompanionProps={controls?:{current:TourControls|null};live?:boolean;companion?:boolean}
export function Player({tour,steps,step,origin,tabs,uiFr,mode,fr,highlight,pluginControls,go,end,browse,save,guide='Laya',assistant,controls,live,companion}:Props & CompanionProps & {guide?:string;assistant?:GuideChoice}){
  const dashboard=useDashboardText()
  const showcase=tour.id==='openbot.floating-voice'&&!highlight
  const scene=useRef<HTMLDivElement>(null)
  const t=(en:string,f:string)=>fr?f:en
  const [index,jump]=useState(()=>resumeIndex(tour.steps,steps,step))
  const visited=useRef<number[]>([]),following=useRef(false)
  const [practiced,setPracticed]=useState(()=>new Set<number>())
  const [seenTarget,setSeenTarget]=useState(false)
  const recover=useRef(!!step)
  const [filled,confirmInput]=useState(false),[compact,collapse]=useState(false)
  const [tipOpen,showTip]=useState(false)
  const [boxes,draw]=useState<Box[]>([]),[paused,pause]=useState(false),[retry,reload]=useState(0),[missing,miss]=useState(false)
  const [navLandmarks,setNavLandmarks]=useState<NavLandmarks>({boxes:[],rail:false,mobileTrigger:false,drawerOpen:false})
  const [sidebarInset,setSidebarInset]=useState(0)
  const [previousPageKey,setPreviousPageKey]=useState(()=>tourPageKey(origin??`${location.pathname}${location.search}`))
  const scrolledNavKey=useRef(''),scrolledElRef=useRef<HTMLElement|null>(null)
  const [anchorBox,setAnchorBox]=useState<Box|undefined>(undefined)
  const [holdingAnchor,setHoldingAnchor]=useState(false)
  const [parkedLayout,setParkedLayout]=useState<TourLayout|undefined>(undefined)
  const parkTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined)
  const lastLayoutRef=useRef<TourLayout|undefined>(undefined)
  const [cardSize,setCardSize]=useState({width:TOUR_DESKTOP_CARD_WIDTH,height:TOUR_DEFAULT_CARD_HEIGHT})
  const [copyOverflow,setCopyOverflow]=useState(false)
  const [direction,setDirection]=useState<'next'|'back'|'jump'>('next')
  const [readyToSlide,setReadyToSlide]=useState(false)
  const [snapping,setSnapping]=useState(false)
  const initialSettled=useRef(false),holdingAnchorRef=useRef(false),ignoreScrollUntil=useRef(0),snapTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined)
  const copyRef=useRef<HTMLDivElement>(null)
  const [sound,enable]=useState(showcase),[talking,speak]=useState(false),[asking,ask]=useState(false),[size,resize]=useState([innerWidth,innerHeight,0])
  holdingAnchorRef.current=holdingAnchor
  function snapBriefly(){
    setSnapping(true)
    clearTimeout(snapTimer.current)
    snapTimer.current=setTimeout(()=>setSnapping(false),150)
  }
  const voice=sound&&!live
  const closed=useRef(false),card=useRef<HTMLElement>(null),pluginControlsRef=useRef(pluginControls)
  pluginControlsRef.current=pluginControls
  const current=steps[index],demo=mode==='show'
  const builtin= tour.id==='openbot.automation'
  const personal=tour.group==='personal'
  const crossPlugin=personal||tour.group==='stack'
  const appOwner=tour.plugin??(crossPlugin?/^\/([a-z0-9-]+):/.exec(current.page)?.[1]:undefined)
  const example=demo&&tour.id.startsWith('openbot.')?current.example:undefined
  const reviewing=builtin?practiced.size>0&&current.id!=='result':current.page==='/automations?job=new'&&practiced.has(automationGroup(steps,index))
  const control=!appOwner&&current.target?dashboardMap.get(current.target):undefined
  const wideNow=size[0]>=TOUR_WIDE_BREAKPOINT
  const currentLocation=resolveTourLocation(current.page,fr,{tabs,appOwner,mobile:!wideNow,uiFr,dashboard})
  const exploring=mode==='explore'&&!highlight&&!showcase
  const showNavOrientation=!showcase&&!highlight&&!exploring
  const pageSwitched=!showcase&&!highlight&&!(exploring&&following.current)&&currentLocation.pageKey!==previousPageKey
  const multiPage=new Set(steps.map(a=>tourPageKey(a.page))).size>1
  const mock=personal&&(demo||reviewing)&&!!control?.requires?.length&&!control.open
  const form=mock||builtin&&(example||reviewing)&&current.page==='/automations?job=new'
  const s=form?{...current,page:current.page.split('?')[0],target:`preview.${current.id}`,targets:undefined}:current
  const manualReview=seenTarget&&!boxes.length&&mode==='guide'&&s.advance==='next'
  const ready=showcase||boxes.length>0||manualReview,wait=mode==='guide'&&!reviewing&&['click','input','event'].includes(s.advance??'')
  const preview=demo||reviewing||showcase
  const weekly=wait&&tour.id==='openbot.automation'&&current.target==='job.when'
  const title=builtin&&preview&&current.target==='job.create'?t('A weekly task in action','La tâche en action'):local(s.title,fr)
  const description=builtin&&preview&&current.target==='job.create'?t('The example is active on Mondays. Nothing has been scheduled in your account.','Dans la démo, la tâche est active le lundi. Rien n’est planifié dans votre compte.'):
    builtin&&preview&&current.target==='job.when'?t('The last number, 1, sets Monday. The first two set the time to 09:00 UTC.','Le dernier chiffre, 1, indique le lundi. Les deux premiers règlent l’heure à 9 h UTC.'):
    weekly?t('Use the example or enter `0 9 * * 1` to enable **Next**.','Utilisez l’exemple ou entrez `0 9 * * 1` pour activer **Suivant**.'):
    builtin&&exploring&&current.target==='job.create'?t('Créer (Create) starts a real schedule. Annuler (Cancel) leaves without saving.','Créer active une vraie tâche. Annuler permet de quitter sans enregistrer.'):
    builtin&&exploring&&current.target==='job.when'?t('Advanced cron uses UTC. `0 9 * * 1` means Monday at 09:00 UTC.','Les expressions cron utilisent le temps UTC. `0 9 * * 1` indique le lundi à 9 h UTC.'):
    local(s.description,fr)
  const last=index===steps.length-1
  const [more,options]=useState(false)
  const hint=manualReview?t('Check the result before continuing.','Vérifiez le résultat avant de continuer.'):missing?t('We couldn’t find this on the page. Try again or skip this step.','Cet élément est introuvable. Réessayez ou passez cette étape.'):
    !ready?s.navigate==='manual'?t('Follow the directions above to open the page.','Suivez les indications pour ouvrir la page.'):t('Finding the right spot…','Recherche en cours…'):
    wait?s.advance==='click'?t('Select the highlighted button to continue.','Sélectionnez le bouton indiqué pour continuer.'):
      s.target==='job.when'||s.target==='job.create'?'':
      s.advance==='input'?t('Fill in the highlighted fields, then choose Next.','Remplissez les champs indiqués, puis choisissez Suivant.'):
      t('This step continues when the action is complete.','La visite continue dès que l’action est terminée.'):''
  const [away,setAway]=useState(false)
  const visible=!paused&&!away&&!compact&&!more&&!missing&&(showcase||boxes.length>0&&matchesTourPage(s))
  const announced=useRef({started:false,visible:-1,missing:-1,paused:false})
  function emit(type:string){
    const detail={type,tourId:tour.id,stepId:s.id,title,description:tourText(description)}
    window.dispatchEvent(new CustomEvent('ob-companion-tour',{detail}))
  }
  useLayoutEffect(()=>{
    if(!controls)return
    controls.current={tourId:tour.id,stepId:s.id,paused,visible,missing,command(name){
      if(closed.current)return false
      if(name==='tour_stop'){finish(false);return true}
      if(name==='tour_pause'){options(false);collapse(false);pause(true);return true}
      if(name==='tour_resume'){pause(false);ask(false);return true}
      if(paused||more||away||highlight||exploring)return false
      if(name==='tour_previous'){
        if(!visited.current.length)return false
        back();return true
      }
      if(!visible||!showcase&&!matchesTourPage(s)||wait&&!(s.advance==='input'&&filled))return false
      next();return true
    }}
    return ()=>{controls.current=null}
  })
  useEffect(()=>{
    const state=announced.current
    if(closed.current)return
    if(!state.started){state.started=true;emit('tour.started')}
    if(state.paused!==paused){state.paused=paused;emit(paused?'tour.paused':'tour.resumed')}
    if(visible&&state.visible!==retry){state.visible=retry;emit('tour.step.visible')}
  },[paused,visible,retry])
  useEffect(()=>{
    if(!exploring||paused)return
    function follow(){
      const i=steps.findIndex(a=>matchesTourPage(a))
      setAway(i<0)
      if(i>=0&&steps[i].page!==s.page)move(i,'follow')
    }
    const timer=setInterval(follow,250)
    return ()=>clearInterval(timer)
  },[exploring,paused,s.id])
  function record(status:Progress['status']){if(!highlight)save(tour,{mode,status,step:s.id})}
  function finish(done:boolean){
    if(closed.current)return
    closed.current=true;record(done?'completed':'ended');end(done)
    emit(done?'tour.completed':'tour.stopped')
  }
  function move(n:number,kind:'back'|'follow'|'restart'|'skip'|'go'='go'){
    if(n>=steps.length){finish(true);return}
    if(kind==='restart'){visited.current=[];setPracticed(new Set())}
    else if(kind!=='back'&&kind!=='skip'&&n!==index)visited.current.push(index)
    const switchingPage=n!==index&&tourPageKey(steps[n].page)!==tourPageKey(steps[index].page)
    if(n!==index)setPreviousPageKey(tourPageKey(steps[index].page))
    setDirection(kind==='back'||n<index?'back':n>index?'next':'jump')
    initialSettled.current=true
    setReadyToSlide(true)
    if(switchingPage){
      setHoldingAnchor(false)
      setAnchorBox(undefined)
      clearTimeout(parkTimer.current)
      if(lastLayoutRef.current){
        setParkedLayout(lastLayoutRef.current)
        parkTimer.current=setTimeout(()=>setParkedLayout(undefined),280)
      }
    }else{
      clearTimeout(parkTimer.current)
      setParkedLayout(undefined)
      setHoldingAnchor(true)
    }
    ignoreScrollUntil.current=Date.now()+420
    following.current=kind==='follow'
    recover.current=kind==='back'||Math.abs(n-index)>1||n===index
    setSeenTarget(false)
    if(!following.current)collapse(false)
    confirmInput(false)
    options(false);draw([]);miss(false);ask(false);pause(false);setAway(false);jump(Math.max(0,n));reload(r=>r+1)
  }
  function back(){const n=visited.current.pop();if(n!==undefined)move(n,'back')}
  const skip=()=>last?finish(false):move(index+1,s.optional&&!ready?'skip':'go')
  const next=()=>{
    if(closed.current)return
    emit('tour.step.completed')
    move(index+1)
  }
  const initialReady=showcase||missing||s.navigate==='manual'||boxes.length>0
  useEffect(()=>{
    if(initialSettled.current||!initialReady)return
    let frame1=0,frame2=0
    frame1=requestAnimationFrame(()=>{
      frame2=requestAnimationFrame(()=>{
        initialSettled.current=true
        setReadyToSlide(true)
      })
    })
    return ()=>{cancelAnimationFrame(frame1);cancelAnimationFrame(frame2)}
  },[initialReady])
  useEffect(()=>()=>{clearTimeout(snapTimer.current);clearTimeout(parkTimer.current)},[])
  useEffect(()=>{
    const vv=window.visualViewport
    const syncViewport=()=>resize(prev=>{
      const nextW=innerWidth,nextH=vv?.height??innerHeight,nextO=vv?.offsetTop??0
      return prev[0]===nextW&&prev[1]===nextH&&prev[2]===nextO?prev:[nextW,nextH,nextO]
    })
    const onResize=()=>{
      snapBriefly()
      syncViewport()
    }
    const onScroll=(e:Event)=>{
      if(holdingAnchorRef.current||Date.now()<ignoreScrollUntil.current)return
      if(e.target instanceof Element&&e.target.closest('.ob-tour'))return
      snapBriefly()
    }
    syncViewport()
    window.addEventListener('resize',onResize)
    window.addEventListener('scroll',onScroll,{capture:true,passive:true})
    vv?.addEventListener('resize',onResize)
    vv?.addEventListener('scroll',onResize)
    return ()=>{
      window.removeEventListener('resize',onResize)
      window.removeEventListener('scroll',onScroll,{capture:true})
      vv?.removeEventListener('resize',onResize)
      vv?.removeEventListener('scroll',onResize)
    }
  },[])
  const [w,h,offset=0]=size,wide=w>=TOUR_WIDE_BREAKPOINT
  const [editing,setEditing]=useState(false)
  const [recall,setRecall]=useState(false)
  useEffect(()=>{
    function trackField(){
      const el=document.activeElement
      setEditing(!!el?.matches('input,textarea,[contenteditable=true]')&&!el.closest('.ob-tour'))
    }
    trackField()
    document.addEventListener('focusin',trackField)
    document.addEventListener('focusout',trackField)
    return ()=>{document.removeEventListener('focusin',trackField);document.removeEventListener('focusout',trackField)}
  },[])
  const expanded=asking||more
  const typing=!wide&&editing&&h<510&&!expanded&&!paused&&mode==='guide'
  const tip=exploring&&!wide&&!tipOpen&&!expanded&&!paused
  const activeTarget=boxes[0]??(missing||showcase||s.navigate==='manual'?undefined:anchorBox)
  const computedLayout=computeTourLayout({
    viewportWidth:w,
    viewportHeight:h,
    viewportOffsetTop:offset,
    leftInset:sidebarInset,
    target:activeTarget,
    cardWidth:cardSize.width,
    cardHeight:cardSize.height,
    expanded,
    showcase,
    exploring,
  })
  const useParked=!!parkedLayout&&!boxes.length&&!missing&&s.navigate!=='manual'&&!expanded&&!showcase&&wide
  const layout=useParked?parkedLayout:computedLayout
  lastLayoutRef.current=layout
  const slideEnabled=readyToSlide&&!snapping
  useLayoutEffect(()=>{
    const panel=card.current
    if(!panel||away||compact)return
    const measure=()=>{
      const width=Math.round(panel.offsetWidth)
      const height=Math.round(panel.offsetHeight)
      if(width>0&&height>0)setCardSize(prev=>Math.abs(prev.width-width)<=1&&Math.abs(prev.height-height)<=1?prev:{width,height})
      const copyEl=copyRef.current
      setCopyOverflow(!!copyEl&&copyEl.scrollHeight>copyEl.clientHeight+1)
    }
    measure()
    if(typeof ResizeObserver==='undefined')return
    const observer=new ResizeObserver(measure)
    observer.observe(panel)
    if(copyRef.current)observer.observe(copyRef.current)
    return ()=>observer.disconnect()
  },[away,compact,s.id,retry,more,asking,paused,tip,typing,filled,missing,ready,wide,w,h])
  const userOpenedDrawer=navLandmarks.drawerOpen&&s.open!=='navigation'&&!showcase&&!paused&&!away&&!compact
  useLayoutEffect(()=>{
    if(!card.current||wide||away||compact||exploring||more||asking||userOpenedDrawer)return
    const root=document.documentElement
    root.style.setProperty('--tour-room',`${Math.max(140,layout.y-offset-10)}px`)
    return ()=>{root.style.removeProperty('--tour-room')}
  },[wide,h,offset,away,compact,more,asking,exploring,userOpenedDrawer,layout.y])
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
    if((s.navigate!=='manual'||demo)&&location.pathname+location.search!==destination&&
      !((highlight||exploring||crossPlugin)&&matchesTourPage(s)&&!s.split))go(destination)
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
      if(mode==='guide'&&current.target==='job.create'&&current.advance==='event'&&!appOwner)setPracticed(old=>new Set(old).add(automationGroup(steps,index)))
      next()
    },100)}
    function render(nextBoxes:Box[]){
      if(nextBoxes.length){
        setSeenTarget(true);recover.current=false;miss(false)
        if(holdingAnchorRef.current)ignoreScrollUntil.current=Date.now()+420
        clearTimeout(parkTimer.current)
        setParkedLayout(undefined)
        setHoldingAnchor(false)
        setAnchorBox(nextBoxes[0])
      }
      draw(nextBoxes)
    }
    function unavailable(){
      if(closed.current)return
      if(announced.current.missing!==retry){announced.current.missing=retry;emit('tour.target.missing')}
      if(s.optional)return skip()
      if(recover.current&&!highlight&&(crossPlugin||!!tour.plugin||tour.group==='org')&&mode==='guide'&&!reviewing&&matchesTourPage(s)){
        const opener=prerequisiteIndex(steps,index,pluginControlsRef.current)
        if(opener<index){move(opener,'skip');recover.current=false;return}
      }
      clearTimeout(parkTimer.current)
      setParkedLayout(undefined)
      setHoldingAnchor(false)
      setAnchorBox(undefined)
      miss(true)
    }
    const stop=watchTargets(s,appOwner,reviewing?'explore':companion&&highlight?'guide':mode,render,advance,unavailable,confirmInput,builtin,crossPlugin||(!(tour.plugin&&s.page.startsWith(`/${tour.plugin}:`))&&(companion||live)))
    return ()=>{stop();clearTimeout(pending)}
  },[s.id,paused,retry,away,compact,reviewing,live])
  useEffect(()=>{
    if(showcase||paused||away||compact||!ready||missing||more)return
    const auto=(highlight&&!live)||mode==='show'&&s.advance!=='next'||mode==='guide'&&['timer','ready'].includes(s.advance??'')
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
      const spokenPage=pageSwitched?(fr?`Page ${currentLocation.pageLabel}. `:`Now in ${currentLocation.pageLabel}. `):''
      const line=tourText(`${spokenPage}${title}. ${description}`)
      const lang=fr?'fr':'en'
      void audio.say(line,'laya',lang,()=>{if(!disposed)void audio.say(line,'browser',lang,()=>schedule(delay))})
    }
    return ()=>{disposed=true;clearTimeout(timer);audio.dispose();speak(false)}
  },[s.id,paused,retry,voice,live,ready,missing,fr,away,more,compact])
  useEffect(()=>{
    function key(e:KeyboardEvent){
      const openDrawer=document.querySelector<HTMLElement>('[aria-label="Navigation"]:not([aria-hidden="true"])')
      const drawerVisible=!!openDrawer&&openDrawer.getClientRects().length>0&&openDrawer.getBoundingClientRect().width>40
      if(e.isComposing||document.querySelector('dialog[open]')||userOpenedDrawer||drawerVisible)return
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
  useEffect(()=>{
    if(showcase||s.navigate==='manual'&&!boxes.length){
      setHoldingAnchor(false)
      setAnchorBox(undefined)
    }
  },[showcase,s.navigate,boxes.length])
  useEffect(()=>setRecall(false),[editing,h,s.id])
  useEffect(()=>{
    const measureSafeInset=(drawerRight?:number)=>{
      const sidebar=document.querySelector<HTMLElement>('aside.ob-sidebar')
      const sidebarRight=sidebar&&sidebar.getClientRects().length?Math.max(0,Math.round(sidebar.getBoundingClientRect().right)):0
      const nextInset=Math.max(sidebarRight,drawerRight??0)
      setSidebarInset(prev=>prev===nextInset?prev:nextInset)
    }
    measureSafeInset()
    if(showcase||paused||away||compact){
      setNavLandmarks(prev=>prev.boxes.length||prev.rail||prev.mobileTrigger||prev.drawerOpen?{boxes:[],rail:false,mobileTrigger:false,drawerOpen:false}:prev)
      const onResize=()=>measureSafeInset()
      window.addEventListener('resize',onResize)
      return ()=>{window.removeEventListener('resize',onResize)}
    }
    let lastKey=''
    let clearTimer:ReturnType<typeof setTimeout>|undefined
    let subWaitTimer:ReturnType<typeof setTimeout>|undefined
    let pendingSubSince=0
    const stepKey=`${s.id}:${retry}`
    const serialize=(n:NavLandmarks)=>`${n.rail?1:0}:${n.mobileTrigger?1:0}:${n.drawerOpen?1:0}:${n.drawerRight??0}:${n.railAnchor?`${n.railAnchor.x.toFixed(1)},${n.railAnchor.y.toFixed(1)}`:''}:${n.mobileAnchor?`${n.mobileAnchor.x.toFixed(1)},${n.mobileAnchor.y.toFixed(1)}`:''}:${n.boxes.map(b=>`${b.x.toFixed(1)},${b.y.toFixed(1)},${b.width.toFixed(1)},${b.height.toFixed(1)}`).join('|')}`
    const syncNav=()=>{
      if(!showNavOrientation){
        // Even in explore/highlight modes, still track an open Navigation Drawer so
        // mobile sheets yield cleanly and desktop cards stay clear of the Drawer.
        const drawer=document.querySelector<HTMLElement>('[aria-label="Navigation"]:not([aria-hidden="true"])')
        const dr=drawer&&drawer.getClientRects().length?drawer.getBoundingClientRect():null
        const drawerOpen=!!dr&&dr.width>40&&dr.right>0&&dr.left<(window.innerWidth||dr.right)
        const drawerRight=drawerOpen&&dr?Math.round(Math.min(window.innerWidth||dr.right,dr.right)):undefined
        measureSafeInset(drawerRight??0)
        const next:NavLandmarks={boxes:[],rail:false,mobileTrigger:false,drawerOpen,drawerRight}
        const nextKey=serialize(next)
        if(nextKey!==lastKey){
          lastKey=nextKey
          setNavLandmarks(prev=>serialize(prev)===nextKey?prev:next)
        }
        return
      }
      const onPage=matchesTourPage(s)
      if(!onPage&&s.navigate!=='manual'){
        measureSafeInset()
        // Preserve previous nav boxes during the brief in-flight auto-navigation
        // so the sidebar highlight smoothly glides instead of blinking dark.
        clearTimer??=setTimeout(()=>{
          if(!matchesTourPage(s)){
            lastKey=''
            setNavLandmarks({boxes:[],rail:false,mobileTrigger:false,drawerOpen:false})
          }
        },600)
        return
      }
      if(clearTimer){clearTimeout(clearTimer);clearTimer=undefined}
      let found=findNavLandmarks(currentLocation,onPage?boxes:[],{includeInPageTabs:onPage})
      measureSafeInset(found.drawerOpen?found.drawerRight:0)
      if(found.scrollTarget&&(scrolledNavKey.current!==stepKey||scrolledElRef.current!==found.scrollTarget)){
        scrolledNavKey.current=stepKey
        scrolledElRef.current=found.scrollTarget
        scrollNavSubIntoView(found.scrollTarget)
        found=findNavLandmarks(currentLocation,onPage?boxes:[],{includeInPageTabs:onPage})
      }
      // On expanded-sidebar /config/* steps, coalesce briefly (<=90ms) while
      // ConfigCategories mounts so primary + sub-link commit in the same frame.
      const awaitingSub=onPage&&Boolean(currentLocation.subNav)&&!found.rail&&!found.mobileTrigger&&!found.drawerOpen&&found.boxes.length===1&&!found.scrollTarget
      if(awaitingSub){
        if(!pendingSubSince)pendingSubSince=Date.now()
        if(Date.now()-pendingSubSince<90){
          subWaitTimer??=setTimeout(()=>{subWaitTimer=undefined;syncNav()},95)
          return
        }
      }else{
        pendingSubSince=0
        if(subWaitTimer){clearTimeout(subWaitTimer);subWaitTimer=undefined}
      }
      const next:NavLandmarks={boxes:found.boxes,railAnchor:found.railAnchor,mobileAnchor:found.mobileAnchor,rail:found.rail,mobileTrigger:found.mobileTrigger,drawerOpen:found.drawerOpen,drawerRight:found.drawerRight}
      const nextKey=serialize(next)
      if(nextKey!==lastKey){
        lastKey=nextKey
        setNavLandmarks(prev=>serialize(prev)===nextKey?prev:next)
      }
    }
    syncNav()
    const timer=setInterval(syncNav,160)
    const observer=typeof MutationObserver!=='undefined'?new MutationObserver(syncNav):undefined
    const sidebarEl=document.querySelector('aside.ob-sidebar')
    const splitEl=document.querySelector('.ob-split-row')??document.getElementById('ob-main')
    if(observer&&sidebarEl)observer.observe(sidebarEl,{childList:true,subtree:true,attributes:true,attributeFilter:['class','aria-current']})
    if(observer&&splitEl)observer.observe(splitEl,{childList:true,subtree:true,attributes:true,attributeFilter:['aria-current','aria-selected']})
    if(observer)observer.observe(document.body,{childList:true})
    window.addEventListener('resize',syncNav)
    window.addEventListener('scroll',syncNav,{capture:true,passive:true})
    return ()=>{
      clearInterval(timer)
      if(clearTimer)clearTimeout(clearTimer)
      if(subWaitTimer)clearTimeout(subWaitTimer)
      observer?.disconnect()
      window.removeEventListener('resize',syncNav)
      window.removeEventListener('scroll',syncNav,{capture:true})
    }
  },[s.id,s.navigate,retry,paused,away,compact,showcase,showNavOrientation,currentLocation.pageKey,currentLocation.primaryNav,currentLocation.subNav,currentLocation.tabNav,boxes])
  const spotlightTarget=showcase||paused||userOpenedDrawer?[]:boxes.length>0?boxes:holdingAnchor&&!missing&&anchorBox?[anchorBox]:[]
  const spotlightBoxes=useSpotlightBoxes(spotlightTarget,slideEnabled)
  const navTarget=!showNavOrientation||paused?[]:navLandmarks.boxes
  const navSpotlightBoxes=useSpotlightBoxes(navTarget,slideEnabled)
  const effectiveTrail=wide?currentLocation.trail:currentLocation.trail.filter(seg=>!seg.groupHeading)
  const displayTrail:TourTrailSegment[]=!wide&&currentLocation.primaryNav?[{ui:t('Menu','Menu')},...effectiveTrail]:effectiveTrail
  const cardRect:Box={x:layout.x,y:layout.y,width:cardSize.width,height:cardSize.height}
  const compactTargets=boxes.filter(r=>r.width<320&&r.height<180)
  const overlapsRect=(a:Box,b:Box)=>a.x<b.x+b.width&&a.x+a.width>b.x&&a.y<b.y+b.height&&a.y+a.height>b.y
  const railAnchor=navLandmarks.rail&&!userOpenedDrawer&&showNavOrientation&&!paused&&!away&&!compact?navLandmarks.railAnchor:undefined
  const railCalloutPos=(()=>{
    if(!railAnchor)return null
    const left=Math.round(railAnchor.x+railAnchor.width+10)
    const calloutW=Math.min(230,Math.max(120,w-left-12))
    const calloutH=76
    const anchorCenterY=Math.round(railAnchor.y+railAnchor.height/2)
    const candidates=[
      anchorCenterY,
      Math.round(railAnchor.y-calloutH/2-8),
      Math.round(railAnchor.y+railAnchor.height+calloutH/2+8),
    ].map(y=>Math.max(calloutH/2+10,Math.min(h-calloutH/2-10,y)))
    const blockers=[cardRect,...compactTargets]
    for(const top of candidates){
      const rect:Box={x:left,y:top-calloutH/2,width:calloutW,height:calloutH}
      if(!blockers.some(b=>overlapsRect(rect,b))){
        return {left,top,shifted:Math.abs(top-anchorCenterY)>16}
      }
    }
    return null
  })()
  const mobilePillPos=(()=>{
    const anchor=!wide&&pageSwitched&&!userOpenedDrawer&&showNavOrientation&&!paused&&!away&&!compact?navLandmarks.mobileAnchor:undefined
    if(!anchor)return null
    const left=Math.max(8,Math.round(anchor.x))
    const top=Math.round(anchor.y+anchor.height+8)
    const pillRect:Box={x:left,y:top,width:Math.min(w-16,260),height:34}
    if(overlapsRect(pillRect,cardRect)||boxes.some(b=>overlapsRect(pillRect,b)))return null
    return {left,top}
  })()
  const showLocationBar=!showcase&&!highlight&&(!exploring||multiPage)
  const locationQuiet=!pageSwitched&&!multiPage
  const railParentTrail=currentLocation.trail.length>1?currentLocation.trail.slice(0,-1).map(seg=>seg.ui).join(' › '):''
  const railLeafSegment=currentLocation.trail[currentLocation.trail.length-1]
  const mobilePillPrefix=currentLocation.trail.length>1?`${t('Menu','Menu')} › ${currentLocation.trail[0].ui} › `:`${t('Menu','Menu')} › `
  if(away)return <div className="tour-pick"><button onClick={()=>move(index)}>{t('Return to lesson','Retour à la leçon')}</button><button aria-label={t('End tour','Terminer la visite')} onClick={()=>finish(false)}>×</button></div>
  const soundLabel=voice?t('Mute','Couper le son'):t('Listen','Écouter')
  const style={transform:`translate3d(${layout.x}px, ${layout.y}px, 0)`,maxHeight:layout.maxHeight}
  if(compact)return <button className="tour-pick tour-orb" onClick={()=>collapse(false)}><AgentOrb state="idle" size={32}/>{title}</button>
  return <>
    {preview&&<div className={`tour-shield${form||showcase?' tour-stage':''}`} aria-hidden="true"/>}
    {showcase&&<div ref={scene} className="tour-voice" inert={paused||more} data-paused={paused||more}>
      <TourVoice assistant={assistant} fr={fr} step={s.id} paused={paused||more} sound={voice} auto={demo} next={next} run={retry}/>
    </div>}
    {form&&<div className="tour-simulation" data-paused={paused||more}>
      <strong>{reviewing?t('Already created · Example only','Déjà créée · Exemple seulement'):mock?t('Preview only','Aperçu seulement'):t('New automation · Preview','Nouvelle automatisation · Aperçu')}</strong>
      {mock?<div data-ob-tour={`preview.${current.id}`}><small>{title}</small><div className="tour-typing">{current.sample??control?.example??description}</div></div>:steps.filter(a=>a.page===current.page&&a.example).map(a=>{
        const row=a.example!,active=a.id===current.id
        return <div data-ob-tour={`preview.${a.id}`} key={a.id}>
          <small>{local(row.label,fr)}</small>
          <div key={current.id} className={active?'tour-typing':''}>{steps.indexOf(a)<=index?local(row.value,fr):'—'}</div>
          {active&&row.result&&<strong className="tour-result">{local(row.result,fr)}</strong>}
        </div>
      })}
    </div>}
    {!showcase&&!paused&&(spotlightBoxes.length>0||navSpotlightBoxes.length>0)&&<svg className="tour-art" aria-hidden="true">
      <defs><mask id="tour-cut"><rect width="100%" height="100%" fill="white"/>{spotlightBoxes.map((r,i)=><rect className="tour-cut-box" key={i} x={r.x-6} y={r.y-6} width={r.width+12} height={r.height+12} rx="14" fill="black"/>)}{navSpotlightBoxes.map((r,i)=><rect className="tour-cut-nav" key={`nav-${i}`} x={r.x-4} y={r.y-4} width={r.width+8} height={r.height+8} rx="10" fill="black"/>)}</mask></defs>
      {!exploring&&spotlightBoxes.length>0&&<rect width="100%" height="100%" mask="url(#tour-cut)" fill={s.highlight==='spotlight'||s.restrict?'#03071299':'#03071238'}/>}
      {navSpotlightBoxes.length>0&&<g key={`nav:${currentLocation.pageKey}:${retry}`} className="tour-nav-group">
        {navSpotlightBoxes.map((r,i)=><rect key={i} className={`tour-nav-ring${pageSwitched?' tour-nav-ring-switched':''}`} data-switched={pageSwitched?'true':undefined} data-demo={demo?'true':undefined} x={r.x-2} y={r.y-2} width={r.width+4} height={r.height+4} rx="10" fill="none"/>)}
      </g>}
      {!userOpenedDrawer&&boxes.length>0&&<g key={`${s.id}:${retry}`}>
      {boxes.map(({x,y,width:a,height:d},i)=>{
        const u=x+a/2,v=y+d/2,dir=u>w/2?-1:1,dy=v>h/2?-1:1,px=u+dir*Math.min(80,a/3),py=v+dy*(d/2+10)
        return <g key={i} stroke="currentColor" strokeWidth={3} fill="none" strokeLinecap="round" strokeLinejoin="round">
          {s.highlight==='underline'?<path pathLength={1} d={`M${x} ${y+d+5} q${a/2} 5 ${a} -1`}/>:s.highlight==='pulse'||a>160||d>h*.5||s.target==='job.create'?<rect className={exploring?'':'tour-pulse'} x={x-3} y={y-3} width={a+6} height={d+6} rx="12"/>:s.highlight!=='arrow'&&<ellipse pathLength={1} cx={u} cy={v} rx={a*.55+8} ry={d*.61+6} transform={`rotate(-2 ${u} ${v})`}/>}
          {!exploring&&(s.highlight==='arrow'||wide&&s.arrow!==false&&a<160&&!demo)&&d<h*.6&&<path pathLength={1} d={`M${px+dir*61} ${py+dy*54} q${-dir*52} 1 ${-dir*61} ${-dy*54} l${-dir*6} ${dy*17} m${dir*6} ${-dy*17} l${dir*15} ${dy*9}`}/>}
          {demo&&<g transform={`translate(${a>180?x+a-42:u},${Math.min(v,Math.max(0,h-34))})`}><path className="tour-cursor" fill="currentColor" stroke="white" strokeWidth="1.5" d="M0 0L5 28 12 21 19 32 24 29 17 18 28 16Z"/></g>}
        </g>
      })}
      </g>}
    </svg>}
    {railCalloutPos&&railLeafSegment&&<div className={`tour-nav-callout${pageSwitched?' tour-nav-callout-switched':''}`} data-shifted={railCalloutPos.shifted?'true':undefined} aria-hidden="true" style={{left:railCalloutPos.left,top:railCalloutPos.top}}>
      {railParentTrail&&<span className="tour-nav-callout-parent">{railParentTrail}</span>}
      <strong className="tour-nav-callout-leaf">{railLeafSegment.ui}{railLeafSegment.gloss&&<span className="tour-location-gloss">{formatGloss(railLeafSegment.ui,railLeafSegment.gloss)}</span>}</strong>
    </div>}
    {mobilePillPos&&railLeafSegment&&<div className="tour-mobile-nav-pill" aria-hidden="true" style={{left:mobilePillPos.left,top:mobilePillPos.top}}>
      <span>{mobilePillPrefix}</span><strong>{formatTrailSegment(railLeafSegment)}</strong>
    </div>}
    {!wide&&userOpenedDrawer?<button className="tour-pick tour-orb tour-drawer-peek" onClick={()=>window.dispatchEvent(new CustomEvent('ob-tour-nav',{detail:false}))}><AgentOrb state="idle" size={28}/><span>{t('Back to tour','Retour à la visite')}</span></button>:
    <section ref={card} tabIndex={-1} role="dialog" aria-modal={demo||undefined} aria-label={title} data-weekly={weekly&&ready&&!paused||undefined} data-placement={layout.placement} data-sliding={slideEnabled?'true':undefined} data-dir={direction} className={`tour-panel tour-card${exploring?' tour-explore':''}${typing?' tour-typing-bar':''}`} style={style}>
      <header><span className="tour-avatar"><AgentOrb state={talking?'working':asking?'thinking':'idle'} size={32}/></span><small>{paused?t('Paused','En pause'):preview?t('Demo','Démo'):highlight?t('Help','Aide'):exploring?t('Explore','Exploration'):t('Guide','Guide')}{!highlight&&!exploring&&` · ${index+1}/${steps.length}`}</small>
        {(!wide||exploring)&&!preview&&!expanded&&!highlight&&<button className="tour-icon" aria-label={t('Minimize','Réduire')} onClick={()=>exploring&&!wide&&tipOpen?showTip(false):collapse(true)}>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d={tip?'M5 16h14':'m6 9 6 6 6-6'}/></svg>
        </button>}
        <button className="tour-sound" disabled={live} aria-label={soundLabel} title={soundLabel} aria-pressed={voice} onClick={()=>enable(!voice)}>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 9h4l5-5v16l-5-5H3Z M16 8q4 4 0 8 M19 5q7 7 0 14"/></svg>
          <span>{soundLabel}</span>
        </button><button className="tour-close" aria-label={t('End tour','Terminer la visite')} onClick={()=>finish(false)}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button></header>
      {tip?<button className="tour-tip" onClick={()=>{showTip(true);card.current?.focus({preventScroll:true})}} aria-expanded={false}>
        <strong aria-live="polite">{title}</strong><span>{t('Show tip','Voir le conseil')}</span>
      </button>:<>
      {!highlight&&!exploring&&<div className="tour-progress" role="progressbar" aria-label={t('Progress','Progression')} aria-valuemin={1} aria-valuemax={steps.length} aria-valuenow={index+1}><span style={{transform:`scaleX(${(index+1)/Math.max(1,steps.length)})`}}/></div>}
      <div ref={copyRef} className="tour-copy" tabIndex={copyOverflow?0:undefined}><div aria-live="polite" aria-atomic="true">{!more&&<div key={`${s.id}:${retry}`} className="tour-step-body" data-dir={direction}>
        {!exploring&&!highlight&&<span className="tour-sr">{fr?`Étape ${index+1} sur ${steps.length}`:`Step ${index+1} of ${steps.length}`}</span>}
        {(wide||appOwner)&&!exploring&&<small className="tour-eyebrow">{appOwner&&`${appOwner} · `}{local(tour.title,fr)}</small>}
        {showLocationBar&&<div className={`tour-location${pageSwitched?' tour-location-switched':''}${locationQuiet?' tour-location-quiet':''}`} data-page-switched={pageSwitched?'true':undefined}>
          <span className="tour-location-badge">
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d={pageSwitched?'M5 12h14m-6-6 6 6-6 6':'M12 21s-6-5.3-6-10a6 6 0 1 1 12 0c0 4.7-6 10-6 10Zm0-8a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z'}/></svg>
            <span>{pageSwitched?t('Switched page','Nouvelle page'):t('Page','Page')}</span>
            <span className="tour-sr">: </span>
          </span>
          <nav className="tour-location-nav" aria-label={t('Navigation path','Chemin d’accès')}>
            <ol className="tour-location-trail">
              {displayTrail.map((part,i)=><li key={`${part.ui}-${i}`} className="tour-location-segment">
                {i>0&&<><span className="tour-sr">, </span><span className="tour-location-sep" aria-hidden="true">›</span></>}
                <span className={i===displayTrail.length-1?'tour-location-leaf':undefined}>
                  <span lang={part.uiLang}>{part.ui}</span>{part.gloss&&<span className="tour-location-gloss">{formatGloss(part.ui,part.gloss)}</span>}
                </span>
              </li>)}
            </ol>
          </nav>
        </div>}
        <h3>{title}</h3>
        {example&&!form&&ready&&<div className="tour-example" data-paused={paused||more}>
          <small>{t('Example','Exemple')} · {local(example.label,fr)}</small>
          <div className="tour-typing">{local(example.value,fr)}</div>
          {example.result&&<strong className="tour-result">{local(example.result,fr)}</strong>}
        </div>}
        {weekly&&filled?<p role="status">{t('✓ Monday at 09:00 UTC · Draft only','✓ Lundi à 9 h UTC · Brouillon')}</p>:<Markdown allowedElements={['p','strong','em','code','pre','ul','ol','li','br']} unwrapDisallowed>{description}</Markdown>}
        {weekly&&!filled&&ready&&!paused&&!missing&&<button className="tour-fill" onClick={()=>{
          const target=Array.from(document.querySelectorAll<HTMLElement>('[data-ob-tour="job.when"]')).find(el=>el.getClientRects().length&&el.closest('[role=dialog]')?.querySelector('[data-ob-tour="job.create"]'))
          target?.dispatchEvent(new Event('ob-tour-weekly-draft'))
          card.current?.focus({preventScroll:true})
        }}>{t('Use example','Utiliser l’exemple')}</button>}
        {hint&&!paused&&<p className="tour-hint">{hint}</p>}
        {mode==='show'&&!mock&&s.sample&&<pre>{s.sample}</pre>}
        {!paused&&s.image&&<img src={s.image} alt={title} referrerPolicy="no-referrer"/>}
        {!paused&&s.video&&<video src={s.video} controls/>}
        {s.code&&<pre>{s.code} <button onClick={()=>void navigator.clipboard.writeText(s.code!)}>{t('Copy','Copier')}</button></pre>}
      </div>}</div>
      {!more&&asking&&<Questions fr={fr} step={s.id} tour={tour} live={live}/>}
      {more&&<nav className="tour-options" aria-label={local(tour.title,fr)}><h3>{local(tour.title,fr)}</h3><button onClick={()=>move(0,'restart')}>{t('Start over','Recommencer')}</button>{steps.map((a,i)=>{
        const stepOwner=tour.plugin??(crossPlugin?/^\/([a-z0-9-]+):/.exec(a.page)?.[1]:undefined)
        const stepTrail=multiPage?formatTrail(resolveTourLocation(a.page,fr,{tabs,appOwner:stepOwner,mobile:!wide,uiFr,dashboard}).trail):''
        return <button key={a.id} autoFocus={index===i} aria-current={index===i?'step':undefined} onClick={()=>move(i)}><span>{i+1}. {local(a.title,fr)}</span>{stepTrail&&<small className="tour-option-page">{stepTrail}</small>}</button>
      })}</nav>}
      </div>
      {!paused&&<footer className="tour-links">
        {!showcase&&!tour.id.startsWith('target.')&&<button onClick={()=>{options(false);pause(true);ask(true)}}>{t(`Ask ${guide}`,`Demander à ${guide}`)}</button>}
        {highlight?<button onClick={()=>{finish(false);browse()}}>{t('All tours','Toutes les visites')}</button>:<button aria-expanded={more} onClick={()=>options(!more)}>{more?t('Close list','Fermer la liste'):exploring?t('Explore topics','À explorer'):t('All steps','Les étapes')}</button>}
      </footer>}
      {typing&&recall&&<div className="tour-recall" role="status">{tourText(description)}</div>}
      {!more&&<footer>
        {typing&&<button className="tour-reminder" aria-label={`${t('Step','Étape')} ${index+1}/${steps.length} · ${title}`} aria-expanded={recall} onPointerDown={e=>e.preventDefault()} onMouseDown={e=>e.preventDefault()} onClick={()=>setRecall(!recall)}>{index+1}/{steps.length} {recall?'⌄':'⌃'}</button>}
        {paused?<button className="primary" onClick={()=>{pause(false);ask(false)}}>{t('Resume','Reprendre')}</button>:highlight?<button onClick={()=>finish(false)}>{t('Got it','Compris')}</button>:<>
          {visited.current.length>0&&<button onClick={back} aria-label={t('Back','Retour')}>{typing?'←':t('Back','Retour')}</button>}
          {exploring?<button onClick={()=>finish(true)}>{t('Done exploring','Terminer')}</button>:<>
          {!missing&&<button className="tour-pause" aria-label="Pause" title="Pause" onClick={()=>{options(false);pause(true)}}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M8 5v14M16 5v14" strokeWidth="4"/></svg><span>Pause</span></button>}
          {(wait||missing||!ready)&&<button className="tour-skip" onClick={skip}>{last?t('Leave','Quitter'):t('Skip','Passer')}</button>}
          {wait&&s.advance==='input'&&ready&&!missing&&<button className="primary" disabled={!filled} onClick={next}>{last?t('Finish','Terminer'):t('Next','Suivant')} →</button>}
          {missing&&!manualReview?<button className="primary" onClick={()=>move(index)}>{t('Retry','Réessayer')}</button>:!wait&&ready&&<button className="primary" onClick={next}>{s.action?local(s.action,fr):last?t('Finish','Terminer'):t('Next','Suivant')} →</button>}
          </>}
        </>}
      </footer>}
      </>}
    </section>}
  </>
}

function Questions({fr,step,tour,live}:{fr:boolean;step:string;tour:Tour;live?:boolean}){
  const [question,type]=useState(''),[answer,reply]=useState(''),[recording,record]=useState(false),[pending,wait]=useState(false)
  const recorder=useRef<MediaRecorder|null>(null),life=useRef(new AbortController())
  useEffect(()=>{if(live&&recorder.current?.state==='recording')recorder.current.stop()},[live])
  useEffect(()=>{const ctl=life.current=new AbortController();return ()=>{ctl.abort();recorder.current?.stream.getTracks().forEach(t=>t.stop())}},[])
  async function mic(){
    if(recording){recorder.current?.stop();return}
    const {signal}=life.current
    let stream:MediaStream|undefined
    try{
      stream=await coordinatedCapture({audio:true})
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
    <input autoFocus maxLength={1500} autoComplete="off" value={question} placeholder={fr?'Votre question':'Your question'} onChange={e=>type(e.target.value)}/>
    <button type="button" disabled={pending||live} onClick={mic}>{recording?'Stop':fr?'Dicter':'Dictate'}</button><button disabled={pending||recording}>{pending?'…':fr?'Envoyer':'Send'}</button><p role="status">{answer}</p>
  </form>
}

const SPOTLIGHT_MS=360
function boxesEqual(a:Box[],b:Box[]){
  if(a.length!==b.length)return false
  return a.every((r,i)=>{
    const o=b[i]
    return Math.abs(r.x-o.x)<=0.5&&Math.abs(r.y-o.y)<=0.5&&Math.abs(r.width-o.width)<=0.5&&Math.abs(r.height-o.height)<=0.5
  })
}

function useSpotlightBoxes(target:Box[],animate:boolean){
  const [rendered,setRendered]=useState<Box[]>(target)
  const currentRef=useRef<Box[]>(target)
  const targetKey=target.map(b=>`${b.x.toFixed(1)},${b.y.toFixed(1)},${b.width.toFixed(1)},${b.height.toFixed(1)}`).join('|')
  useEffect(()=>{
    const reduced=typeof window.matchMedia==='function'&&window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if(!target.length){
      currentRef.current=[]
      setRendered(prev=>prev.length?[]:prev)
      return
    }
    const from=currentRef.current
    if(!from.length||!animate||reduced||boxesEqual(from,target)){
      currentRef.current=target
      setRendered(prev=>boxesEqual(prev,target)?prev:target)
      return
    }
    const start=performance.now()
    let raf=0
    const tick=(now:number)=>{
      const p=Math.min(1,(now-start)/SPOTLIGHT_MS)
      const eased=easeTourSlide(p)
      const frame=target.map((to,i)=>lerpBox(from[Math.min(i,from.length-1)],to,eased))
      currentRef.current=frame
      setRendered(frame)
      if(p<1)raf=requestAnimationFrame(tick)
    }
    raf=requestAnimationFrame(tick)
    return ()=>cancelAnimationFrame(raf)
  },[targetKey,animate])
  return rendered
}
