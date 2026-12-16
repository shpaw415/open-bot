import {useEffect, useRef, useState} from 'react'
import {guideName, validGuide, type GuideChoice} from '../../../packages/ai/src/guide-names'
import {line} from './narration'
import AgentOrb from './AgentOrb'
import './tour-voice.css'

type Props = {assistant?:GuideChoice; fr:boolean; step:string; paused:boolean; sound:boolean; auto:boolean; next:()=>void; run:number}

export function TourVoice({assistant,fr,step,paused,sound,auto,next,run}:Props) {
  const t=(en:string,f:string)=>fr?f:en
  const narrator=validGuide(assistant)?assistant:{guide:'Laya',variant:'female'} as const
  const name=guideName(narrator.guide,narrator.variant)
  const greeting=line(narrator,fr?'fr':'en','preview')
  const reply=line(narrator,fr?'fr':'en','style')
  const question=t('How would you explain things to me?','Comment ça se passe quand j’ai besoin d’une explication ?')
  const transcript=t('Transcript','Transcription')
  const [phase,setPhase]=useState(0)
  const [fraction,setFraction]=useState(0)
  const advance=useRef(next)
  advance.current=next
  const elapsed=useRef(0)
  const audio=useRef<HTMLAudioElement|null>(null)
  const exchange=step==='exchange', modal=step==='transcript'
  const clip=exchange?(phase===0?greeting:phase===3?reply:null):null
  useEffect(()=>{setPhase(0)},[run,fr,name])
  useEffect(()=>{
    elapsed.current=0
    setFraction(0)
    if(!clip||typeof Audio==='undefined')return
    const player=new Audio(clip.path)
    audio.current=player
    return ()=>{player.pause();player.removeAttribute('src');audio.current=null}
  },[run,clip?.path,phase])
  useEffect(()=>{
    if(paused||step==='draft'||(!auto&&(!exchange||phase===4)))return
    const player=audio.current
    const duration=clip?Math.max(3000,clip.caption.length*62):exchange?[0,2000,1200,0,1800][phase]:9000
    let last=performance.now(),disposed=false
    if(player&&sound&&!player.ended)void player.play()?.catch(()=>{})
    const timer=setInterval(()=>{
      if(disposed)return
      const now=performance.now()
      elapsed.current+=now-last
      last=now
      // A blocked, missing or stalled recording must never strand the demo.
      const playing=player&&sound&&!player.paused&&Number.isFinite(player.duration)
      const progress=player?.ended?1:playing?player.currentTime/player.duration:elapsed.current/duration
      if(phase===3)setFraction(progress)
      if(progress<1&&elapsed.current<duration+10000)return
      clearInterval(timer)
      if(exchange&&phase<4)setPhase(phase+1)
      else advance.current()
    },80)
    return ()=>{disposed=true;clearInterval(timer);player?.pause()}
  },[step,phase,run,auto,sound,paused,clip?.path])

  const status=[t('Welcome back','Bon retour'),t('Listening','Écoute'),t('Thinking','Réflexion'),t('Speaking','Réponse'),transcript][phase]
  const words=reply.caption.split(' ')
  const caption=[greeting.caption,question,'…',words.slice(0,Math.ceil(words.length*fraction)).join(' '),reply.caption][phase]
  return <>
    <div className="tv-chat" inert={modal}>
      <small>{t('Sample chat · Microphone off','Discussion fictive · Micro désactivé')}</small>
      <div className="tv-line">
        <div><b role="status">{name} · {exchange?status:step==='orb'?t('Tap to start','Touchez pour commencer'):t('Ready','Disponible')}</b>
          {exchange&&<div>{caption}</div>}</div>
        <button className="tv-orb" data-phase={exchange?phase:'idle'} disabled={step!=='orb'&&!(exchange&&phase===4)} aria-label={exchange?transcript:t(`Talk to ${name}`,`Parler à ${name}`)} onClick={next}>
          {exchange&&phase!==4?<span aria-hidden="true">{[10,20,32,16,28,38,21,14,8].map((height,i)=><i key={i} style={{height,animationDelay:`-${i*.13}s`}}/>)}</span>:<AgentOrb state="idle" size={64}/>}
        </button>
      </div>
      <label>{t('Draft','Brouillon')}<textarea rows={2} defaultValue={t('Help me prepare a short talk about…','Aide-moi à préparer une présentation sur…')}/></label>
      {step==='draft'&&<div className="tv-live-cta">
        <button type="button" onClick={()=>window.dispatchEvent(new CustomEvent('ob-companion-open'))}>
          {t(`Talk live with ${name}`,`Parler en direct avec ${name}`)}
        </button>
      </div>}
    </div>
    {modal&&<section role="dialog" aria-label={transcript} className="tv-modal">
      <header><strong>{transcript}</strong><button aria-label={t('Close transcript','Fermer la transcription')} onClick={next}>×</button></header>
      <b>{name}</b><p>{greeting.caption}</p><b>{t('You','Vous')}</b><p>{question}</p><b>{name}</b><p>{reply.caption}</p>
    </section>}
  </>
}
