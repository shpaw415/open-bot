import BaseTextField, {
  type TextFieldProps,
} from "@shpaw415/mui-lite/TextField"

export type { TextFieldProps }

/**
 * mui-lite's TextField with autofill-safe defaults.
 *
 * The dashboard is mostly ordinary fields (search boxes, names, prompts) and
 * isolated secret fields, and a browser that offers a saved login or address
 * inside them drops an email or a password into unrelated inputs. Marking a
 * field `off` keeps address/contact autofill out; a password-shaped field gets
 * `new-password`, which is what tells a password manager not to fill a saved
 * credential there. Fields that really take a saved entry (the sign-in forms)
 * pass their own `autoComplete`, which always wins.
 */
function TextField({ autoComplete, ...props }: TextFieldProps) {
  return (
    <BaseTextField
      {...props}
      autoComplete={
        autoComplete ?? (props.type === "password" ? "new-password" : "off")
      }
    />
  )
}

export default TextField
