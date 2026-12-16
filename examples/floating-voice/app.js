const $ = selector => document.querySelector(selector)
const fr = new URLSearchParams(location.search).get('lang') === 'fr'
document.documentElement.lang = fr ? 'fr' : 'en'
const t = (en, french) => fr ? french : en
const modal = window.openbot?.modal
const orb = $('#orb')
const status = $('output')
const start = t('Play sample conversation', 'Simuler une conversation')
const route = location.pathname.split('/').filter(Boolean).pop()
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const lines = [
  t('Welcome back! What are you working on?', 'Bon retour ! Sur quoi travailles-tu ?'),
  t('I need an opening for my talk.', 'Je cherche une introduction pour ma présentation.'),
  t('Start with a question. What surprised you most about your topic ?', 'Commence par une question. Qu’est-ce qui t’a le plus surpris dans ton sujet ?'),
]

async function play() {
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
    orb.title = status.textContent
    orb.focus()
  }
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
  if (route === 'floating') document.body.classList.add('floating')
  else {
    $('main').hidden = false
    $('#intro').textContent = t('Tap the orb to try a simulated voice exchange. No microphone required.', 'Touchez la bulle pour simuler un échange vocal, sans micro.')
  }
  for (const height of [8,16,28,18,34,20,10]) {
    const bar = document.createElement('i')
    bar.style.height = height + 'px'
    bar.style.animationDelay = -height / 23 + 's'
    orb.firstElementChild.append(bar)
  }
  orb.hidden = false
  orb.title = start
  orb.setAttribute('aria-label', start)
  orb.onclick = play
}
