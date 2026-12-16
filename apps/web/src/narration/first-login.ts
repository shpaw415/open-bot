// Both voices for each personality ask the same questions.
const intimate = {
  profile: ["<soft>I’d love to get to know you a little.</soft> [pause] You can skip any question. With memory on, I can remember your preferences for next time.", "<soft>J’aimerais mieux te connaître.</soft> [pause] Tu peux passer chaque question. Si tu actives la mémoire, je pourrai retenir tes préférences pour la prochaine fois."],
  occupation: ["What fills your days lately? [pause] Maybe it’s work, school, or looking after someone.", "Qu’est-ce qui occupe tes journées ces temps-ci ? [pause] Le travail, les études, un proche dont tu prends soin ?"],
  interests: ["When you have a little time to yourself, what do you love doing?", "Quand tu as un moment pour toi, qu’est-ce que tu aimes faire ?"],
  goals: ["What’s one thing I could help with that would make your day a little easier?", "Qu’est-ce que je pourrais faire pour te faciliter un peu la vie ?"],
  familiarity: ["Have you used an AI assistant before? [pause] It’s fine if this is your first time.", "Tu as déjà utilisé une intelligence artificielle pour t’aider ? [pause] Ça peut très bien être ta première fois."],
  style: ["Do you like a quick answer, or would you rather we take it step by step?", "Tu préfères une réponse courte ou tu aimes qu’on avance pas à pas ?"],
  more: ["<soft>Is there anything else you’d like me to know about you?</soft>", "<soft>Il y a autre chose que tu aimerais me dire sur toi ?</soft>"],
  choice: ["I’ll be your everyday assistant. [pause] For the closest match to what you hear now, I recommend Open-bot AI. Or you can set up your own provider and pick a matching voice.", "Je t’accompagnerai au quotidien. [pause] Pour retrouver cette expérience, je te conseille Open-bot AI. Tu peux aussi configurer ton fournisseur et choisir la voix qui correspond."],
  personalize: ["Let’s see what could help you day to day. [pause] Keep what feels useful and leave the rest for later.", "Regardons ce qui pourrait t’aider au quotidien. [pause] Garde ce qui te plaît. Le reste peut attendre."],
}

const professional = {
  profile: ["These questions are optional. [pause] With memory enabled, I can use your preferences in future conversations.", "Ces questions sont facultatives. [pause] Si vous activez la mémoire, je pourrai tenir compte de vos préférences lors de nos prochains échanges."],
  occupation: ["What’s your main occupation or area of study?", "Quelle est votre activité principale ou votre domaine d’études ?"],
  interests: ["Which subjects interest you most outside of work?", "Quels sujets vous intéressent le plus en dehors du travail ?"],
  goals: ["Which tasks would you like my help with first?", "Pour quelles tâches souhaitez-vous mon aide en priorité ?"],
  familiarity: ["How often do you use AI assistants?", "À quelle fréquence utilisez-vous des assistants d’intelligence artificielle ?"],
  style: ["How should I present my answers? [pause] A brief summary, a detailed explanation, or a list of actions?", "Quel format préférez-vous pour mes réponses ? [pause] Un résumé, une explication détaillée ou une liste d’actions ?"],
  more: ["Are there other preferences or constraints I should take into account?", "Y a-t-il d’autres préférences ou contraintes à prendre en compte ?"],
  choice: ["I’ll be your default assistant. [pause] I recommend Open-bot AI for the closest match to this experience. Alternatively, configure your provider and select the matching voice manually.", "Je vous accompagnerai au quotidien. [pause] Pour retrouver cette expérience, je recommande Open-bot AI. Vous pouvez aussi configurer votre fournisseur et sélectionner la voix correspondante manuellement."],
  personalize: ["Review the recommendations and select what you’d like to use. You can change these choices later.", "Consultez les recommandations et sélectionnez ce qui vous sera utile. Vous pourrez modifier vos choix plus tard."],
}

const creative = {
  profile: ["Let’s sketch a little portrait of you. [pause] Skip any question you like. With memory on, I can keep your preferences in mind for future projects.", "On fait ton portrait en quelques questions ? [pause] Réponds à celles qui te plaisent. Si tu actives la mémoire, je pourrai retenir tes préférences pour nos futurs projets."],
  occupation: ["What are you working on these days? [pause] A job, a course, a project of your own?", "Sur quoi tu travailles en ce moment ? [pause] Un mandat, un cours, un projet personnel ?"],
  interests: ["What’s something you could spend hours exploring just for fun?", "Quel sujet pourrais-tu explorer pendant des heures, juste pour le plaisir ?"],
  goals: ["What would you like us to bring to life together?", "À quelle idée aimerais-tu qu’on donne vie ensemble ?"],
  familiarity: ["Have you tried creating with AI before, or is this your first experiment?", "Tu as déjà créé quelque chose avec l’intelligence artificielle ou c’est ta première expérience ?"],
  style: ["How do you like your ideas served? [pause] A quick sketch, a few different directions, or a detailed plan?", "Tu préfères que je te propose une esquisse, plusieurs pistes ou un plan détaillé ?"],
  more: ["Anything else you’d like to add to the picture?", "Tu veux ajouter une dernière touche à ton portrait ?"],
  choice: ["I’ll be your everyday creative partner. [pause] Want to keep this sound and style? I recommend Open-bot AI. Or build your own setup by choosing a provider and a matching voice.", "On fera équipe au quotidien. [pause] Pour garder cette voix et ce style, je te conseille Open-bot AI. Tu peux aussi personnaliser le tout en choisissant ton fournisseur et la voix correspondante."],
  personalize: ["Here are a few ideas for your workspace. [pause] Which ones would you like to try?", "Voici quelques idées pour ton espace de travail. [pause] Lesquelles as-tu envie d’essayer ?"],
}

const funny = {
  profile: ["A few optional questions. [pause] No grades, I promise. [chuckle] Turn on memory and I can remember your preferences next time.", "Quelques questions au choix. [pause] Promis, ça ne compte pas pour le bulletin. [chuckle] Si tu actives la mémoire, je pourrai retenir tes préférences pour la prochaine fois."],
  occupation: ["What keeps you busy most days? [pause] And yes, studying counts as work.", "Qu’est-ce qui occupe tes journées ? [pause] Et oui, étudier, ça compte comme du travail."],
  interests: ["What could you talk about for hours without checking the time?", "De quoi pourrais-tu parler pendant des heures sans regarder l’heure ?"],
  goals: ["Which task do you want off your plate first? [pause] Please say paperwork. I’m terrible at dishes.", "De quelle tâche tu veux te débarrasser en premier ? [pause] J’espère que c’est la paperasse. La vaisselle, c’est pas mon fort."],
  familiarity: ["How often do you use AI assistants? [pause] First date, or are we old friends?", "Tu utilises souvent des assistants d’intelligence artificielle ? [pause] Premier rendez-vous ou vieille habitude ?"],
  style: ["Should I keep it short, explain every step, or throw in the occasional joke?", "Tu préfères que je fasse court, que je détaille les étapes ou que je glisse une blague de temps en temps ?"],
  more: ["Anything else I should know? [pause] Strong opinions about pineapple on pizza are welcome.", "Autre chose à me dire ? [pause] J’accepte même les opinions sur les ananas dans la pizza."],
  choice: ["You’ve got me as your everyday assistant. [chuckle] For the same voice and delivery, I recommend Open-bot AI. Or set up your own provider and pick the matching voice. The jokes come with me.", "On va se parler souvent ! [chuckle] Pour retrouver cette voix et ce style, je te conseille Open-bot AI. Sinon, configure ton fournisseur et choisis la voix correspondante. Les blagues sont incluses."],
  personalize: ["Here are a few suggestions. Pick your favorites. [pause] I promise the others won’t take it personally.", "Voici quelques suggestions. Choisis tes préférées. [pause] Les autres ne le prendront pas mal, promis."],
}

export const firstLogin = {
  Laya: { ...intimate, preview: ["<soft>Let’s take it one step at a time.</soft>", "<soft>On avance ensemble, à ton rythme.</soft>"] },
  Ero: { ...professional, preview: ["Let’s start with your top priority.", "Commençons par votre priorité."] },
  Yuri: { ...creative, preview: ["What if we tried a whole new angle?", "Et si on changeait complètement de perspective ?"] },
  Donny: { ...funny, preview: ["I’m all ears. [chuckle] Well, technically, a microphone.", "Je suis tout ouïe. [chuckle] Enfin, tout micro."] },
}
