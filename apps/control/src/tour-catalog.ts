import type {InstalledPlugin} from '@open-bot/db'
import {parseStackAppPage} from '@open-bot/plugin-kit'
import {searchTargets} from './tour-search'
import {dashboardMap,type DashboardControl} from '../../../packages/plugin-kit/src/tour-map'
import {validTourTargets} from '../../../packages/plugin-kit/src/plugin-tour-targets'
import {pages,pluginTourPage,type Step,type Tour} from '../../../packages/plugin-kit/src/tours'

type Target = DashboardControl & {id:string;target:string;plugin?:string;reveals:string[]}
type Access = {admin:boolean;team:boolean;locked:boolean}

export function tourCatalog(access:Access,plugins:InstalledPlugin[]){
  const byId=new Map<string,Target>()
  const allowed={admin:access.admin,personal:!access.team,unlocked:!access.team||access.admin,model:!access.locked}
  for(const [id,meta] of dashboardMap){
    if(!meta.permission||allowed[meta.permission])byId.set(id,{...meta,id,target:id,reveals:[]})
  }
  const pluginTabs=new Map<string,Set<string>>()
  for(const {pluginId,enabled,manifest} of plugins){
    if(!enabled||!/^[a-z0-9][a-z0-9-]{1,62}$/.test(pluginId))continue
    const d=manifest.dashboard as {tabs?:{id:string;kind:string}[];tourTargets?:unknown}|undefined
    const appTabs=Array.isArray(d?.tabs)?d.tabs.filter(t=>t?.kind==='app'&&typeof t.id==='string').map(t=>t.id):[]
    if(appTabs.length)pluginTabs.set(pluginId,new Set(appTabs))
    if(!appTabs.length||!validTourTargets(d?.tourTargets,appTabs))continue
    const scope=(name:string)=>`plugin.${pluginId}.${name}`
    for(const {page,target,purpose,behavior,action,risk,requires,keywords,example} of d!.tourTargets){
      const id=scope(target)
      byId.set(id,{id,plugin:pluginId,page:pluginTourPage(pluginId,page),target,purpose,behavior,action,risk,
        requires:requires?.map(scope),keywords,example:risk==='sensitive'?undefined:example,reveals:[]})
    }
  }
  const rows=[...byId.values()]
  for(const t of rows)for(const parent of t.requires??[])byId.get(parent)?.reveals.push(t.id)
  const hostPages=pages.filter(p=>p!=='/admin'||access.admin)
  const hostNames=['page',...rows.filter(t=>!t.plugin).map(t=>t.id)]
  const find=(page:string,name:string)=>{
    const owner=/^\/([a-z0-9-]+):/.exec(page)?.[1]
    const t=byId.get(owner?`plugin.${owner}.${name}`:name)
    return t&&t.target===name&&(t.page===page||t.global&&hostPages.includes(page)&&page!=='/admin')?t:undefined
  }
  const isPluginAppPage=(page:string)=>{
    const app=parseStackAppPage(page)
    return !!(app&&pluginTabs.get(app.pluginId)?.has(app.tabId))
  }
  const registered=(page:string,name:string)=>name==='page'?(hostPages.includes(page)&&page!=='/admin')||isPluginAppPage(page):!!find(page,name)
  function check(tour:Tour){
    for(const step of tour.steps){
      const targets=[step.target??'page',...step.targets??[]].map(name=>find(step.page,name))
      const first=targets[0]
      if((first?.plugin||isPluginAppPage(step.page))&&(step.open||step.split||step.sample||step.callback))throw Error('Personal app steps allow declared anchors only')
      if(step.advance==='event'&&!(first?.success||first?.id==='chat.write'))throw Error(`No confirmation event for ${step.id}`)
      if(step.advance==='input'&&targets.some(t=>t?.action!=='input'))throw Error(`Expected editable fields for ${step.id}`)
      if(step.advance==='click'&&targets.some(t=>t&&t.risk!=='none'))throw Error(`Use confirmed event or manual Next for ${step.id}`)
      if(first?.open&&!step.open)step.open=first.open
    }
    // Follow the same forward-only branches as the player. Returning to a
    // page cannot rely on its earlier dialog still being open.
    for(const mobile of [true,false]){
      const flags={mobile,desktop:!mobile,admin:access.admin,team:access.team,personal:!access.team}
      let previous=''
      const seen=new Set<string>()
      for(let i=0;i<tour.steps.length;i++){
        const step=tour.steps[i],match=!step.when||flags[step.when]
        if(match){
          if(previous!==step.page)seen.clear()
          previous=step.page
          const targets=[step.target??'page',...step.targets??[]].map(n=>find(step.page,n))
          for(const t of targets){
            if(!t)continue
            for(const required of t.requires??[]){
              if(t.open||required==='job.new'||get(required).page!==step.page)continue
              if(!seen.has(required))throw Error(`${step.id} needs ${required} first; use ob-tour path ${t.id}`)
            }
          }
          for(const t of targets)if(t&&!step.optional)seen.add(t.id)
          if(['job.cron','job.once','job.interval'].filter(id=>seen.has(id)).length>1)throw Error('Choose one schedule type per automation')
          if(targets.some(t=>t?.risk==='write'))seen.clear()
        }
        const next=match?step.next:step.alternate
        if(next)i=tour.steps.findIndex(s=>s.id===next)-1
      }
    }
    return tour
  }
  function get(id:string){
    const t=byId.get(id)
    if(!t)throw Error('Unknown or unavailable tour target')
    return t
  }
  function path(ids:string[]){
    const seen=new Set<string>(),result:Target[]=[]
    function visit(id:string){
      if(seen.has(id))return
      seen.add(id)
      const t=get(id)
      t.requires?.forEach(visit)
      result.push(t)
    }
    for(const id of ids){
      const previous=result.at(-1)
      if(previous&&(previous.page!==get(id).page&&previous.navigates!==get(id).page||previous.risk==='write'))seen.clear()
      visit(id)
    }
    return result
  }
  function draft(ids:string[]){
    if(!Array.isArray(ids)||!ids.length||ids.length>60)throw Error('Supply 1–60 target IDs')
    const list=path(ids)
    if(list.length>60)throw Error('More than 60 steps including prerequisites')
    const steps=list.map((t,i):Step=>{
      const detail=list.slice(i+1).find(next=>next.requires?.includes(t.id)&&next.condition)
      const advance=t.success?'event':t.risk!=='none'? 'next':t.action==='input'?'input':
        t.action==='click'&&list[i+1]?.requires?.includes(t.id)?'click':undefined
      return {id:`step-${i+1}`,page:t.page,target:t.target,title:t.purpose,open:t.open,advance,
        description:[t.behavior,detail?.condition,t.example&&`Example: ${t.example}`,
          t.risk==='write'||t.risk==='destructive'?'This is a real change. You can skip it.':''].filter(Boolean).join(' ')}
    })
    return {id:`guide-${crypto.randomUUID()}`,version:1,title:list.at(-1)!.purpose,steps}
  }
  function query(op:string,q:string){
    if(!q?.trim()||q.length>1024)throw Error('Expected a target, page or search text')
    if(op==='page')return rows.filter(t=>t.page===q||!q.includes('?')&&t.page.split('?')[0]===q)
    if(op==='search')return searchTargets(rows,q)
    const t=get(q)
    if(op==='describe')return t
    if(op==='highlight')return {id:`target.${q}`,group:'personal',version:1,title:t.purpose,
      steps:[{id:'help',page:t.page,target:t.target,open:t.open,title:t.purpose,description:[t.condition,t.behavior].filter(Boolean).join(' ')}]}
    if(op==='path')return path([q])
    if(op==='related')return rows.filter(x=>t!==x&&(x.page===t.page||t.reveals.includes(x.id)||t.requires?.includes(x.id)))
    throw Error('Unknown target operation')
  }
  return {hostNames,hostPages,registered,query,draft,check,rows}
}
