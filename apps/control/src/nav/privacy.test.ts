import { expect, test } from "bun:test"
import { normalize, OBNAV_FP_FN, SENSITIVE_MASK } from "./cdp"
import { shapeState } from "./chrome"
import { shapeView } from "./page"
import {
  redactBrowserHeaders,
  redactBrowserReceipt,
  redactBrowserText,
  redactBrowserUrl,
} from "./privacy"

test("browser receipts hide opaque credential URLs without changing explicit eval results", () => {
  const secret = "SYNTHETIC-DO-NOT-PRINT"
  const url = `https://someone:${secret}@login.test/verify?opaque=${secret}#${secret}`
  expect(redactBrowserUrl(url)).toBe("https://login.test/verify")
  expect(redactBrowserUrl(`not-a-url?opaque=${secret}`)).toBe("not-a-url")
  expect(redactBrowserUrl("about:blank")).toBe("about:blank")
  const state = shapeState({
    url,
    title: "Verification",
    text: `Redirect ${url}`,
  })
  expect(JSON.stringify(state)).not.toContain(secret)
  const result = redactBrowserReceipt({ url, value: { explicit: url } })
  expect(result.url).toBe("https://login.test/verify")
  expect(result.value.explicit).toBe(url)
  expect(redactBrowserText(`navigation failed: ${url}`)).not.toContain(secret)
  const view = shapeView(
    { ...normalize({ url }), text: `Redirect ${url}` },
    { width: 640, height: 480, scrollY: 0, scrollHeight: 480 },
  )
  expect(JSON.stringify(view)).not.toContain(secret)
})

test("header values require an allowlist, including unknown application auth names", () => {
  const secret = "SYNTHETIC-HEADER-CREDENTIAL"
  const headers = redactBrowserHeaders({
    Authorization: `Bearer ${secret}`,
    Cookie: `session=${secret}`,
    "Set-Cookie": `sid=${secret}`,
    "X-Linked-Notes-Session": secret,
    "X-Unknown": secret,
    Location: `https://login.test/?opaque=${secret}`,
    "Content-Type": "application/json",
    "Content-Length": "123",
  })
  expect(JSON.stringify(headers)).not.toContain(secret)
  expect(headers?.["Content-Type"]).toBe("application/json")
  expect(headers?.["Content-Length"]).toBe("123")
  expect(headers?.["X-Linked-Notes-Session"]).toBe("[redacted]")
})

test("text verification inputs are masked in-page and at normalization", () => {
  const classify = new Function(
    "el",
    `${OBNAV_FP_FN}; return __obSensitive(el)`,
  )
  for (const label of [
    "Verification code",
    "Security code",
    "Code de vérification",
    "totp",
    "Authenticator code",
  ]) {
    const field = {
      type: "text",
      id: "",
      labels: [{ textContent: label }],
      getAttribute: () => "",
    }
    expect(classify(field)).toBe(true)
    const snapshot = normalize({
      elements: [{ label, value: "123456", editable: true }],
    })
    expect(snapshot.elements[0].value).toBe(SENSITIVE_MASK)
    expect(snapshot.elements[0].sensitive).toBe(true)
  }
  expect(
    classify({
      type: "text",
      id: "",
      labels: [{ textContent: "Postal code" }],
      getAttribute: () => "",
    }),
  ).toBe(false)
})
