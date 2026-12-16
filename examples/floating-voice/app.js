const $ = selector => document.querySelector(selector)
const fr = new URLSearchParams(location.search).get('lang') === 'fr'
document.documentElement.lang = fr ? 'fr' : 'en'
const t = (en, french) => fr ? french : en
const modal = window.openbot?.modal
const orb = $('#orb')
const live = $('#live')
const status = $('output')
const start = t('Play sample conversation', 'Simuler une conversation')
const route = location.pathname.split('/').filter(Boolean).pop()
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const lines = [
  t('Welcome back! What are you working on?', 'Bon retour ! Sur quoi travailles-tu ?'),
  t('I need an opening for my talk.', 'Je cherche une introduction pour ma présentation.'),
  t('Start with a question. What surprised you most about your topic?', 'Commence par une question. Qu’est-ce qui t’a le plus surpris dans ton sujet ?'),
]

async function play() {
  live.disabled = true
  orb.disabled = true
  try {
    orb.dataset.phase = 'listen'
    status.textContent = lines[0]
    await wait(1200)
    status.textContent = lines[1]
    await wait(1000)
    orb.dataset.phase = 'think'
    status.textContent = t('Thinking…', 'Réflexion…')
    await wait(900)
    orb.dataset.phase = 'reply'
    status.textContent = ''
    for (const word of lines[2].split(' ')) {
      status.textContent += word + ' '
      await wait(140)
    }
    delete orb.dataset.phase
    await modal.open({id:'transcript', data:{lines}})
    status.textContent = start
  } catch {
    status.textContent = t('Transcript unavailable. Open in Open-bot.', 'Transcription indisponible. Ouvrez dans Open-bot.')
  } finally {
    orb.disabled = false
    live.disabled = false
    orb.title = status.textContent
    orb.focus()
  }
}

let liveActive = false
async function offerLive() {
  const api = window.openbot
  if (!api?.voice) return
  try {
    await api.system.info()
    if (!api.supports('voice.start')) return
    const offer = await api.voice.availability()
    if (!offer.available) return
    const seconds = Math.min(60, offer.maxDurationSeconds)
    const price = offer.billing === 'payg'
      ? `${offer.creditsPerMinute} ${t('credits/min', 'crédits/min')}`
      : t('Subscription', 'Abonnement')
    const label = t('Try live voice', 'Essayer en direct') + ` · ${seconds} s · ${price}`
    live.textContent = label
    live.hidden = false
    live.onclick = async () => {
      liveActive = true
      live.disabled = true
      if (!document.body.classList.contains('floating')) orb.disabled = true
      status.textContent = t('Review the request in Open-bot.', 'Vérifiez la demande dans Open-bot.')
      try {
        const session = await api.voice.start({
          personality: 'user', language: 'auto', maxDurationSeconds: seconds,
          instructions: t(
            'Help me rehearse the opening of a talk. Keep your replies brief.',
            'Aide-moi à répéter l’introduction d’une présentation. Garde tes réponses brèves.',
          ),
        })
        live.disabled = false
        live.textContent = t('End live session', 'Terminer l’appel')
        live.onclick = () => session.stop()
        status.textContent = t('Live', 'En direct')
        session.on('listening', () => { orb.dataset.phase = 'listen' })
        session.on('interrupted', () => { orb.dataset.phase = 'listen' })
        session.on('thinking', () => { orb.dataset.phase = 'think' })
        session.on('speaking', () => { orb.dataset.phase = 'reply' })
        session.on('transcript', ({ text }) => { status.textContent = text })
        session.on('ended', () => {
          liveActive = false
          delete orb.dataset.phase
          status.textContent = start
          orb.disabled = false
          live.hidden = true
          void offerLive()
        })
      } catch {
        liveActive = false
        status.textContent = t('Live voice didn’t start. Tap the orb for a sample.', 'L’appel n’a pas démarré. Touchez la bulle pour une simulation.')
        live.disabled = orb.disabled = false
      }
    }
  } catch { /* The sample works without a live provider. */ }
}

async function transcript() {
  $('section').hidden = false
  $('h2').textContent = t('Sample conversation', 'Conversation fictive')
  $('#close').textContent = t('Close', 'Fermer')
  $('#close').onclick = () => modal.close()
  $('#done').textContent = t('Done', 'Terminé')
  $('#done').disabled = true
  try {
    const data = await modal.getData()
    if (!Array.isArray(data?.lines) || data.lines.length !== 3) throw Error('Missing lines')
    data.lines.forEach((line, i) => {
      const speaker = document.createElement('strong')
      speaker.textContent = i === 1 ? t('You', 'Vous') : 'Floating Voice'
      const text = document.createElement('p')
      text.textContent = line
      $('article').append(speaker, text)
    })
    $('#done').disabled = false
    $('#done').onclick = () => modal.submit({read:true})
  } catch {
    status.textContent = t('No conversation available.', 'Aucune conversation disponible.')
  }
}

if (route === 'transcript') void transcript()
else {
  const floating = route === 'floating' && window.openbot?.floating
  function panel(expanded) {
    document.body.classList.toggle('floating', !expanded)
    $('main').hidden = !expanded
    const label = expanded ? start : t('Open Floating Voice', 'Ouvrir Floating Voice')
    orb.title = label
    orb.setAttribute('aria-label', label)
    orb.disabled = expanded && liveActive
    orb.onclick = expanded ? play : () => floating.expand()
  }
  panel(!floating)
  if (floating) {
    floating.onExpand(() => panel(true))
    floating.onCollapse(() => panel(false))
  }
  $('#intro').textContent = t('Tap the orb to try a simulated voice exchange. No microphone required.', 'Touchez la bulle pour simuler un échange vocal, sans micro.')
  for (const height of [8,16,28,18,34,20,10]) {
    const bar = document.createElement('i')
    bar.style.height = height + 'px'
    bar.style.animationDelay = -height / 23 + 's'
    orb.firstElementChild.append(bar)
  }
  orb.hidden = false
  if (document.readyState === 'complete') void offerLive()
  else window.addEventListener('load', offerLive, { once: true })
  window.openbot?.lifecycle?.on('resume', () => { if (live.hidden) void offerLive() })
}
