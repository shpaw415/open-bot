import type { JSX } from "react"
import { buttonClasses, focusRing, LogoMark } from "../components/ui"
import { navMatches, usePath } from "../hooks/usePath"

const links = {
  "/": "Browse",
  "/stacks": "Stacks",
  "/publish": "Publish",
  "/account": "Account",
}
const width =
  "mx-auto flex max-w-[1200px] items-center gap-3 px-4 sm:px-6 lg:px-8"

export default function Layout({ children }: { children: JSX.Element }) {
  const path = usePath()
  return (
    <div className="flex min-h-screen flex-col bg-canvas text-ink antialiased">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-accent focus:p-3 focus:text-white"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-40 border-b border-line bg-surface">
        <nav aria-label="Main" className={`${width} h-15 text-sm font-medium`}>
          <a
            href="/"
            className={`mr-auto flex items-center gap-2 text-base font-bold ${focusRing}`}
          >
            <LogoMark />
            open-bot
            <span className="-ml-1 hidden font-normal text-ink-2 sm:inline">
              plugins
            </span>
          </a>
          {Object.entries(links).map(([href, label]) => (
            <a
              key={href}
              href={href}
              aria-current={navMatches(path, href) ? "page" : undefined}
              className={
                href === "/account"
                  ? buttonClasses("secondary", "sm")
                  : `grid h-11 items-center text-ink-2 hover:text-accent aria-[current=page]:font-bold aria-[current=page]:text-accent sm:px-3 ${href === "/" ? "max-sm:hidden" : ""} ${focusRing}`
              }
            >
              {label}
            </a>
          ))}
        </nav>
      </header>
      <main id="main" className="flex-1">
        {children}
      </main>
      <footer className="border-t border-line bg-surface">
        <nav
          aria-label="Footer"
          className={`${width} flex-wrap py-6 text-[13px] text-ink-2`}
        >
          <span className="mr-auto w-full sm:w-auto">
            open-bot plugins — built and maintained by agents.
          </span>
          {Object.entries({ ...links, "/admin": "Admin review" }).map(
            ([href, label]) => (
              <a key={href} href={href} className="hover:text-accent">
                {label}
              </a>
            ),
          )}
        </nav>
      </footer>
    </div>
  )
}
