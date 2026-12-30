import { expect, test } from "bun:test"
import { desktopService, desktopServices } from "./desktop-login-sites"
import { recoveryPolicy } from "./login-recovery"

test("recovery keeps each service, store, client and submission path separate", () => {
  for (const site of desktopServices) {
    const page = (path: string) =>
      recoveryPolicy(site, new URL(path, site.origin))
    for (const path of [
      "/auth/sign-in?next=/",
      "/login#fragment",
      "/oauth/authorize",
      "/redirect",
      "/consent",
      "/new-password",
      "/auth/%6Cogin",
    ])
      expect(page(path), site.id + path).toBeUndefined()
    for (const other of desktopServices) {
      if (other.origin !== site.origin)
        expect(
          recoveryPolicy(site, new URL("/auth/sign-in", other.origin)),
        ).toBeUndefined()
    }
    if (
      site.fields?.ai ||
      site.fields?.steam ||
      ["google", "outlook", "outlook-work"].includes(site.id)
    ) {
      expect(page("/auth/sign-in")).toBeUndefined()
      expect(page(site.entry)).toBeUndefined()
    } else {
      const candidate = page("/auth/sign-in")
      expect(candidate?.moved, site.id).toBe(true)
      expect(candidate?.targets).not.toContain("/auth/sign-in")
      expect(candidate?.targets.join(",")).not.toMatch(
        /challenge|two-factor|verified-device|verify|otp|mfa/i,
      )
    }
  }
  const store = desktopService("newegg-ca")!
  expect(recoveryPolicy(store, new URL(store.entry))).toBeUndefined()
  expect(
    recoveryPolicy(store, new URL("/identity/signin", store.origin))?.targets,
  ).toEqual(["/identity/signin"])
})
