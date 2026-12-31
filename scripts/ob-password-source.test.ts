import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "../packages/db/src/index"
import { PasswordRequests } from "../apps/control/src/password-manager/requests"
import {
  encode,
  rsa,
  type Ticket,
} from "../apps/control/src/password-manager/protocol"
import {
  prepareLink,
  prepareSave,
} from "../apps/web/src/password-manager/vault"
import { invite, transfer } from "./ob-password-source.mjs"

const host = "https://open-bot.example.test",
  origin = "https://login.example.test",
  sessionId = "ses_example"
const bwId = "12345678-1234-1234-1234-123456789abc"
const opId = "a".repeat(26)
const username = "test login",
  password = "only-synthetic-password"
const credentials = { origin, username, password }
const bw = {
  id: bwId,
  type: 1,
  notes: "ignore",
  login: {
    username,
    password,
    totp: "ignore",
    uris: [{ uri: origin + "/login" }],
  },
}
const op = {
  id: opId,
  category: "LOGIN",
  urls: [{ href: origin }],
  fields: [
    { purpose: "USERNAME", value: username },
    { purpose: "PASSWORD", value: password },
  ],
}
const data = await prepareSave("owner", [], null, "open-bot test master")
const keys = await crypto.subtle.generateKey(
  { ...rsa, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) },
  false,
  ["encrypt", "decrypt"],
)
const recipient = encode(await crypto.subtle.exportKey("spki", keys.publicKey))

for (const manager of ["bitwarden", "1password"] as const) {
  test(
    manager +
      " live request uses the selected item, one upload and one owner review only",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "pw-client-"))
      const old = process.env.PATH,
        oldFetch = fetch
      const db = openDatabase(":memory:")
      const requests = new PasswordRequests(18000, 5000)
      const selected = manager === "bitwarden" ? bwId : opId
      const name = manager === "bitwarden" ? "bw" : "op"
      const command =
        manager === "bitwarden"
          ? "get item " + selected + " --nointeraction"
          : "item get " + selected + " --format=json --reveal"
      const fake = (record: unknown) =>
        writeFileSync(
          join(dir, name),
          [
            "#!/bin/sh",
            '[ "$*" = "' + command + '" ] || exit 1',
            "printf '%s' '" + JSON.stringify(record) + "'",
          ].join("\n"),
          { mode: 0o700 },
        )
      try {
        process.env.PATH = dir
        db.setSetting(
          "password_vault_v1:owner",
          JSON.stringify(data.vault.record),
        )
        const api = (action: string, value?: unknown, desktop = false) =>
          requests.handle(
            new Request(host + "/api/passwords/" + action, {
              method: value ? "POST" : "GET",
              body: value ? JSON.stringify(value) : undefined,
              headers: {
                "content-type": "application/json",
                ...(!desktop
                  ? {
                      "sec-fetch-site": "same-origin",
                      "x-open-bot-passwords": "1",
                      origin: host,
                    }
                  : {}),
              },
            }),
            action,
            {
              db,
              owner: "owner",
              role: desktop ? "desktop" : "dashboard",
              origin: host,
              active: () => true,
              ordinary: async () => true,
              changed() {},
            },
          )
        const waiting = api("request", { origin, recipient, sessionId }, true)
        let ticket: Ticket | undefined
        for (let i = 0; i < 100 && !ticket; i++) {
          await Bun.sleep(5)
          ticket = (await (await api("pending")).json()).ticket
        }
        if (!ticket) throw new Error()
        const link = await prepareLink(data.vault, ticket, manager, host)
        const pair = invite(host, manager, link.code)
        expect(() =>
          invite("https://elsewhere.test", manager, link.code),
        ).toThrow()
        expect(() =>
          invite(
            host,
            manager === "bitwarden" ? "1password" : "bitwarden",
            link.code,
          ),
        ).toThrow()
        expect(
          (await api("pair", { ...link.payload, proof: "invalid" })).ok,
        ).toBe(false)
        const receive = api("pair", link.payload)
        await Bun.sleep(60)
        const uploads: Request[] = []
        globalThis.fetch = (async (url: URL | string, options: RequestInit) => {
          expect(String(url)).toBe(host + "/api/passwords/supply")
          expect(options.redirect).toBe("error")
          for (const s of [username, password, pair.key, "ignore"])
            expect(String(options.body)).not.toContain(s)
          const req = new Request(url, options)
          uploads.push(req.clone())
          return requests.supply(req)
        }) as typeof fetch
        for (const item of manager === "bitwarden"
          ? [
              { ...bw, id: opId },
              { ...bw, type: 2 },
              {
                ...bw,
                login: { ...bw.login, uris: [{ uri: origin + ".evil.test" }] },
              },
            ]
          : [
              { ...op, id: bwId },
              { ...op, category: "NOTE" },
              { ...op, urls: [{ href: "https://elsewhere.test/" }] },
            ]) {
          fake(item)
          await expect(transfer(pair, selected)).rejects.toThrow()
        }
        expect(uploads).toHaveLength(0)
        fake(manager === "bitwarden" ? bw : op)
        await transfer(pair, selected)
        const uploaded = await receive
        expect(uploaded.status).toBe(200)
        const { box } = await uploaded.json()
        expect(await link.open(box)).toEqual(credentials)
        expect((await requests.supply(uploads[0]!)).status).toBe(410)
        expect((await api("pair", link.payload)).status).toBe(409)
        expect((await (await api("pending")).json()).ticket.id).toBe(ticket.id)
        requests.clear()
        expect((await waiting).status).toBe(410)
      } finally {
        globalThis.fetch = oldFetch
        process.env.PATH = old
        requests.clear()
        db.close()
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
}
