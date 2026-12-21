export interface Feature {
  title: string
  description: string
  href: string
}

export function FeatureGrid({ features }: { features: Feature[] }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {features.map(({ title, description, href }) => (
        <a
          key={title}
          href={href}
          className="group rounded-xl border border-border bg-card p-5 transition-colors hover:border-accent hover:bg-card-hover focus-visible:outline-offset-4"
        >
          <h3 className="flex items-start justify-between gap-2 font-semibold">
            {title}
            <span
              aria-hidden="true"
              className="text-muted group-hover:text-foreground"
            >
              →
            </span>
          </h3>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            {description}
          </p>
        </a>
      ))}
    </div>
  )
}

export default FeatureGrid
