import { siteConfig } from "./site.config"

// Script to prevent flash of wrong theme
const themeScript = `
(function() {
  const stored = localStorage.getItem('theme-mode');
  const defaultTheme = '${siteConfig.theme.defaultTheme}';
  const mode = stored || defaultTheme;
  let theme = mode;
  if (mode === 'system') {
    theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  document.documentElement.classList.add(theme);
})();
`

export default function RenderShell({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="description" content={siteConfig.description} />
        <meta name="author" content={siteConfig.author.name} />
        <meta name="color-scheme" content="light dark" />

        {/* Open Graph / Social */}
        <meta property="og:type" content={siteConfig.seo.openGraph.type} />
        <meta
          property="og:site_name"
          content={siteConfig.seo.openGraph.siteName}
        />
        <meta property="og:title" content={siteConfig.seo.defaultTitle} />
        <meta property="og:description" content={siteConfig.description} />
        <meta property="og:locale" content={siteConfig.seo.openGraph.locale} />

        {/* Favicon - inline data URI so nested routes resolve it too */}
        <link
          rel="icon"
          type="image/png"
          href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAEqklEQVRYw+2XXWwUVRTHf3dmd3a72w/a7VKkUilSEVygiPggGjTEB40xGo2KH/GJBCXRF6OJ0RjhVcXE6AuRpBpCiDEmfqEJgZgYbUAoiJXQCqFgCaUt/Ui3+zE7c3yYO7uzLQtbNeGFk9zsTO6d8/+fc/733rNww66zqUoT6zb/4T/WAR16zAfC1/CZB4aAPuAvIA1weGeqOgIB4CTwJPA0sBKYBxhVBuYAY8AxYA/wlX6fRaSMQAB8A7AduAcw/2OWC8AB4G3g0EwSRQIB8CeAD4GbS6sMEEFcG8QFpAKWAmWgzLD3LG5w8gywFfghSELNAH8A+Bxo9YGlkCV3uZfsyFHsqUHEyVaOVSkMM0qodhE1yTuxGld4ZKRI+DTwbDATocDnLcC2IHhh6m8m+neTGTqEFKarT/pQN1Pn9hFbsJ6Gjk2YsRY/G7cC7wKbgHEAFYj+FWAHYKAMCulBRo/vIH+51ytB5Q1TwQREiCbX0LTqVcyapJ8JG9gMdEFJ1Q3AU/67ODkm+vZocFPXU8ocz8aTkjbELeohO9zD5OkvwC34K8PAM0AsSOB2IOWnPjd2ksxQt47ccxhrWsLyjdvouO8NrHiynIQIVryZjntfZ/nG7cQTS0sCVIrpCz+TnzxT8gdrgHagqIFlQL0/mxs5hhTSOnrPSVvnC7SteQ4RyE1dYuDIpyg9L+LS0vEw7Xdv8TDE5eSBd3xl4uYnyI7+jjVvmQ+RAJYCvT6llmKR3QJ2erAsu0qZWLHmYtBWLDFLElY8UayUFW9GlaJFEApTg8FtGdKYxRJYpWy6iJOfo+AoPxquJBEnN1M7VpDA/2AB53PYMFURENchPXYWBFynwPT4wKwopyfO4RZsANJjZxFxqmLsi7C4WimFMkKzVp8/1oWdGcXJTzPUtw9llLgrw+BS/48oZRKyarl46lvPfSATyoyAKktNLkjgcmlliFCspRxdKfLpEQaO7CoCludZ4dhpBk/s1cuNMjCFIhRfqO8UF7zD6GKwBH3oextlEE10osyaGXVVKMNEGWaFIgfmlcog7kUQGwQj0kA0sSq4eBTvXigS6AX6dcGJJFYSnX/XzNusWisYVv17jamX3ow0rngLka6a5LoT4fol6YC/HuBssATDwJdAJwgqVEPDbc/jZEfJj/05t7tAJBNpSp2qa3/stbrFj0bEtX8T196tjHAWZLGHQReQATAvHP2E1rUvoxltAG4CwYzMI5pIIU4WJzPs7WP8XuAqwwhHTKvu19pFDzaJOOtRarUyQvfjHfU28AvwNTA58zo+h9e17AJaEJdQvJXG1FZq2x4iN34KJzsCrnPlZAhgmITrbiGaWN0p4vQAj+jZENCmRwrYD5yH2R2RwusB3wcWlvTll6BSJ1QuRsTtBfkA+Ah962nrB14EugE5vDNVOoh0iyTAXryu5aBOmSdGcfTvtYaDrrWrswowqd/bNYFGP+iyhjOghwHgG+CkDj2C15wKXpNZadjABPAT8Blwh/5+CxDV6V+L197vB+xq/hdYwAJPnMS5+nZwgRG8PT6Np3gBjuvvPwYeB77TWZ6ca5/1rywQTKsm8D1el3zDrr/9A/mE0fKoD/p/AAAAAElFTkSuQmCC"
        />

        <link rel="stylesheet" href="/static/style.css" />
        <title>{siteConfig.seo.defaultTitle}</title>

        {/* Theme initialization script - prevents flash */}
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: inline theme bootstrap, static string */}
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      {/* biome-ignore lint/correctness/useUniqueElementIds: apply-react mounts on #root */}
      <body
        id="root"
        className="bg-background text-foreground antialiased transition-colors"
      >
        {children}
      </body>
    </html>
  )
}
