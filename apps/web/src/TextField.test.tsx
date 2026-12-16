import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import TextField from "./TextField"

// The dashboard's fields must not offer a saved login or address: a browser
// that does drops an email or a password into unrelated inputs. These tests
// check the RENDERED attribute, not the React props. HTML attribute names are
// case-insensitive, so the match is too (mui-lite spreads the prop as given).
const autoCompleteOf = (html: string) =>
  html.match(/autocomplete="([^"]*)"/i)?.[1]

describe("TextField — autofill-safe defaults", () => {
  test("an ordinary field is marked off", () => {
    expect(
      autoCompleteOf(renderToStaticMarkup(<TextField label="Search" />)),
    ).toBe("off")
  })

  test("a password-shaped field gets new-password", () => {
    const html = renderToStaticMarkup(
      <TextField label="API key" type="password" />,
    )
    expect(autoCompleteOf(html)).toBe("new-password")
  })

  test("an explicit autoComplete always wins", () => {
    for (const [type, autoComplete] of [
      ["email", "email"],
      ["password", "current-password"],
      ["text", "one-time-code"],
    ] as const) {
      const html = renderToStaticMarkup(
        <TextField label="Sign in" type={type} autoComplete={autoComplete} />,
      )
      expect(autoCompleteOf(html)).toBe(autoComplete)
    }
  })
})
