import {
  desktopService,
  desktopServices,
  desktopSite,
  reservedLoginOrigin,
} from "./desktop-login-sites"

// Use the same service names in both system prompts and the desktop CLI.
export function desktopLoginLine(sessionId: string) {
  const command = `ob-chrome --session ${sessionId} login`
  const ids = desktopServices.map((s) => s.id).join(", ")
  return (
    "Only the original foreground conversation may request website sign-in. Workers, council members, child sessions and scheduled runs report the blocker without requesting login or handing over the screen for sign-in. " +
    `For a new connection to a built-in site (${ids}), run ${command} SERVICE once. See ${command} --list for aliases and destinations. ` +
    "Keep US and Canadian stores separate. Use outlook for personal mail and outlook-work for work or school. Use google for Google Account only, never third-party OAuth. Use steam for the Store, steam-community for Market, Workshop or Discussions, and steam-support for help. Never approve third-party Steam OpenID. Website sign-in grants no API or Git credentials. " +
    "For AI websites use openai for ChatGPT, anthropic for Claude, zai for Z.ai Chat, and the separate console or platform IDs for developer sites. Use google for Gemini or Google AI Studio and github for GitHub Copilot. AI website guides support email and verification only. Never ask for passwords, codes or sign-in links. Website sessions do not configure models or providers. " +
    "Never search for, navigate to or guess a login page for these services. No vault. When waiting=true, point to “Connect to [site]” in the user's language and end the turn. " +
    "That request automatically checks for moved or changed native forms and reports verified changes to Open-Bot. Never start a second login or file a duplicate report. " +
    "The owner submits each step in Open-Bot's connection modal. Never give browser instructions, request a follow-up message, inspect, record or operate the screen during sign-in. " +
    "Only the modal offers Continue on [site] after two distinct confirmed rejections in this request. Never initiate VNC for sign-in or guess why it failed. " +
    "After the owner confirms the account, Open-Bot resumes the task automatically in this thread's regular Chrome. Leave the account signed in."
  )
}

// Shortcuts carry no path or parameters. For an explicit HTTPS address,
// check the spelling before URL parsing can normalize away a dot segment,
// credentials, a port, or a redirect. Control rechecks every request.
function loginUrl(mode: string, target: string) {
  if (mode === "auto") {
    const service = desktopService(target)
    if (service) return service.origin
  }
  const match =
    /^(https:\/\/(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63})(\/(?!\/)[\w./~-]{0,512})?$/.exec(
      target,
    )
  if (!match) return
  const [, origin, path = "/"] = match
  if (
    origin.length > 160 ||
    origin.includes("xn--") ||
    URL.parse(target)?.pathname !== path
  )
    return
  const site = desktopSite(origin)
  if (site) return site.paths.includes(path) ? site.origin : undefined
  if (!reservedLoginOrigin(origin)) return target
}

if (import.meta.main) {
  const args = Bun.argv.slice(2)
  if (args.length === 1 && args[0] === "--list") {
    const services = desktopServices.map(
      ({ id, name, aliases = [], origin }) => ({
        id,
        name,
        aliases,
        origin,
      }),
    )
    console.log(JSON.stringify({ services }))
  } else {
    const [mode, target] = args
    if (args.length !== 2 || (mode !== "auto" && mode !== "discover"))
      process.exit(1)
    const url = loginUrl(mode, target)
    if (!url) {
      console.error(
        "Use a service from login --list or a known HTTPS login URL for another site. Omit queries, fragments and credentials.",
      )
      process.exit(1)
    }
    console.log(url)
  }
}
