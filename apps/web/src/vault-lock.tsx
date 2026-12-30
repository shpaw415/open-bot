import "./provider-form.css"
import { useDashboardText } from "./dashboard-language"

export function VaultOverrideCheckbox({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  label?: string
}) {
  const { tr } = useDashboardText()
  return (
    <label className="ob-key-override">
      <input type="checkbox" checked={checked} disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)} />
      {label ?? tr("Override API key")}
    </label>
  )
}
