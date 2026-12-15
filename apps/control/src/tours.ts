import type {Db,User} from '@open-bot/db'
import {keyOf,names,pages,parseTour,local,type Tour,type Catalog,type Progress} from '../../../packages/plugin-kit/src/tours'
import {builtins} from './tour-lessons'
import {teamMode} from './team'
import {reply} from './setup'

const json=Response.json
const bad=(error:string,status=400)=>json({error},{status})
const read=<T>(db:Db,key:string,fallback:T):T=>JSON.parse(db.getSetting(key)??'null')??fallback
const personal=(db:Db,id:string)=>read<Pick<Catalog,'auto'|'progress'|'seen'>>(db,`tour:${id}`,{auto:true,progress:{},seen:[]})
const answering=new Set<string>()

export function stats(records:Progress[]){
  const final=records.filter(r=>r.status==='completed'||r.status==='ended')
  const completed=final.filter(r=>r.status==='completed').length
  if(completed<5||final.length-completed<5)return null
  const exits=new Map<string,number>()
  for(const r of final)if(r.status==='ended')exits.set(r.step,(exits.get(r.step)??0)+1)
  return {rate:Math.round(completed*100/final.length),exits:Object.fromEntries([...exits].filter(([,n])=>n>=5))}
}

export async function handleTours(req:Request,url:URL,db:Db,user:User,agent=false){
  const admin=user.role==='admin',team=teamMode(db)==='team'
  const body=req.method==='GET'?{}:await req.json().catch(()=>null)
  if(!body||typeof body!=='object')return bad('Invalid request')
  const org='tour:organization:catalog', custom=`tour_custom:${user.id}`
  const list=(key:string)=>read<Tour[]>(db,key,[])
  const tours=[...builtins.filter(t=>admin||t.group!=='admin'),...list(org),...list(custom),...db.installedPlugins(user.id).flatMap(p=>p.enabled?(p.applied?.tours??[]) as Tour[]:[])]
  if(team)tours.push(...list(`pack_tours:${user.id}`))
  if(req.method==='GET'){
    if(agent)return json({tours,names,pages:pages.filter(p=>p!=='/admin')})
    if(url.searchParams.has('stats')){
      if(!admin)return bad('Admin only',403)
      const all=db.listUsers().map(u=>personal(db,u.id).progress)
      return json(Object.fromEntries(tours.filter(t=>t.group!=='personal').map(t=>[t.id,stats(all.flatMap(p=>p[keyOf(t)]??[]))])))
    }
    return json({...personal(db,user.id),tours,team,fresh:user.createdAt>=Number(db.getSetting('guided_tours_since')??0)})
  }
  if(req.method!=='POST')return bad('POST required',405)
  if(['create','validate','org'].includes(body.op)){
    const shared=body.op==='org'
    if(shared&&(!admin||agent))return bad('Admin only',403)
    try{
      const tour=parseTour(body.tour,shared?'org':'personal')
      if(body.op!=='validate'){
        const key=shared?org:custom
        const others=list(key).filter(t=>t.id!==tour.id)
        if(others.length>=32)return bad('32 tour limit')
        db.setSetting(key,JSON.stringify([...others,tour]))
      }
      return json({id:tour.id})
    }catch(e){return bad(String(e))}
  }
  if(agent)return bad('Dashboard only',403)
  const state=personal(db,user.id)
  const tour=tours.find(t=>keyOf(t)===body.key)
  const step=tour?.steps.find(s=>s.id===body.step)
  if(body.op==='auto'&&typeof body.auto==='boolean')state.auto=body.auto
  else if(body.op==='remove'&&tour&&!tour.id.startsWith('pack.')&&(tour.group==='personal'||(admin&&tour.group==='org'))){
    const key=tour.group==='org'?org:custom
    db.setSetting(key,JSON.stringify(list(key).filter(t=>t.id!==tour.id)))
  }else if(body.op==='seen'&&(tour||body.key==='welcome')){
    if(state.seen.includes(body.key))return json({claimed:false})
    state.seen=[...state.seen.slice(-499),body.key]
  }else if(tour&&step&&body.op==='ask'&&typeof body.text==='string'&&body.text.trim()&&body.text.length<=1500){
    if(answering.has(user.id))return bad('Laya is answering',409)
    answering.add(user.id)
    const fr=body.fr===true
    try{return await reply(db,user,`Lesson: ${local(step.title,fr)}. ${local(step.description,fr)}\nQuestion: ${body.text}`,'tour',req.signal,fr?'fr':'en')}finally{answering.delete(user.id)}
  }else if(tour&&step&&body.op==='progress'&&['running','paused','ended','completed'].includes(body.status)&&['show','guide','explore'].includes(body.mode)){
    state.progress[body.key]={status:body.status,step:step.id,mode:body.mode}
    state.progress=Object.fromEntries(Object.entries(state.progress).slice(-500))
  }else return bad('Invalid tour operation')
  db.setSetting(`tour:${user.id}`,JSON.stringify(state))
  return json({claimed:true})
}
