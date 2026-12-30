import Paper from "@shpaw415/mui-lite/Paper"
import type { ComponentProps, ReactNode } from "react"
import { ChevronDownIcon, WalletIcon } from "./icons"
import "./provider-card.css"

export function ProviderCard({
  className,
  icon,
  title,
  description,
  aside,
  divided = true,
  children,
}: {
  className: string
  icon: ReactNode
  title: string
  description: ReactNode
  aside?: ReactNode
  divided?: boolean
  children: ReactNode
}) {
  return (
    <Paper
      className={`ob-provider-card ${className}`}
      elevation={0}
      element="section"
    >
      <header data-divided={divided}>
        <span className="ob-provider-icon">{icon}</span>
        <h2>{title}</h2>
        <p>{description}</p>
        {aside && <div className="ob-provider-aside">{aside}</div>}
      </header>
      {children}
    </Paper>
  )
}

export function ProviderSelect({
  label,
  ...props
}: ComponentProps<"select"> & { label: string }) {
  return (
    <label className="ob-provider-field">
      {label}
      <span>
        <select {...props} />
        <ChevronDownIcon width={20} height={20} />
      </span>
    </label>
  )
}

export function ProviderActions({
  cost,
  children,
}: {
  cost: string
  children: ReactNode
}) {
  return (
    <div className="ob-provider-actions">
      <p>
        <WalletIcon width={17} height={17} />
        {cost}
      </p>
      {children}
    </div>
  )
}
