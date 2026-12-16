import "./provider-form.css"

export function VaultOverrideCheckbox({
  checked,
  onChange,
  disabled,
  label = "Override API key",
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  label?: string
}) {
  return (
    <label className="ob-key-override">
      <input type="checkbox" checked={checked} disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)} />
      {label}
    </label>
  )
}
