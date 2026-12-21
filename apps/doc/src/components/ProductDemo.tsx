import { useState } from "react"

// Still frames from assets/demos, paced by the reader.
const desktop = [
  {
    label: "Desktop",
    image: "/static/price-check.webp",
    alt: "The supplier’s price list beside a chat report showing three increases above 5%.",
    caption:
      "Ask open-bot to compare two price lists. Check the numbers against the supplier’s site beside the chat.",
  },
  {
    label: "Take control",
    image: "/static/handoff.webp",
    alt: "The assistant is paused while the user completes two-factor verification in the supplier portal.",
    caption:
      "When the portal asks you to verify your identity, take control, sign in and hand the same browser back.",
  },
  {
    label: "Teach Mode",
    image: "/static/teach-mode.webp",
    alt: "The price-check skill in Teach Mode with editable steps for comparing unit prices and saving a CSV.",
    caption:
      "Teach open-bot to compare prices per unit, flag missing pack sizes and save increases above 5% to a CSV.",
  },
]

const stock = [
  {
    label: "Stock app",
    image: "/static/stock-app.webp",
    alt: "The Stock app lists four products with quantities and controls to add or remove items.",
    caption:
      "With the Stock Dashboard plugin, edit inventory in Apps, mention an item with @stock in chat and keep notes beside the conversation.",
  },
  {
    label: "Summary",
    image: "/static/stock-summary.webp",
    alt: "The Summary tab shows the same four products in an open-bot table with a count above it.",
    caption:
      "Stock Dashboard also supplies this built-in summary. It refreshes every ten seconds so you can check quantities without opening the editor.",
  },
]

export function DesktopDemo() {
  return <ProductDemo label="Supplier price check example" views={desktop} />
}

export function PluginDemo() {
  return <ProductDemo label="Stock Dashboard plugin example" views={stock} />
}

function ProductDemo({
  label,
  views,
}: {
  label: string
  views: typeof desktop
}) {
  const [selected, select] = useState(0)
  return (
    <figure className="min-w-0">
      <div className="overflow-hidden rounded-xl border border-border bg-card shadow-xl shadow-black/10">
        <fieldset aria-label={label} className="flex border-b border-border">
          {views.map(({ label }, index) => (
            <button
              key={label}
              type="button"
              aria-pressed={selected === index}
              onClick={() => select(index)}
              className="flex-1 cursor-pointer border-b-2 border-transparent py-3 text-xs font-semibold text-muted hover:bg-card-hover focus-visible:-outline-offset-4 aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-foreground sm:text-sm"
            >
              {label}
            </button>
          ))}
        </fieldset>
        {views.map(({ image, alt }, index) => (
          // Keep the docs router from intercepting the full-size image link.
          <a
            onClick={(event) => event.stopPropagation()}
            key={image}
            hidden={index !== selected}
            href={image}
            target="_blank"
            rel="noopener noreferrer"
            className="cursor-zoom-in"
          >
            <img
              src={image}
              width="1024"
              height="592"
              alt={alt}
              className="w-full"
            />
          </a>
        ))}
      </div>
      <figcaption
        aria-live="polite"
        className="mt-4 min-h-12 text-sm leading-6 text-muted"
      >
        {views[selected]?.caption}
      </figcaption>
    </figure>
  )
}
