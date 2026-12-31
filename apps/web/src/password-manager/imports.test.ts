import { test, expect } from "bun:test"
import { readLogins } from "./imports"

test("Bitwarden JSON uses allowed HTTPS origins only, ignoring extra fields and non-login items", () => {
  const item = {
    type: 1,
    login: {
      username: "me",
      password: "abc",
      totp: "ignore",
      uris: [
        { uri: "https://EXAMPLE.COM/a" },
        { uri: "https://example.com/b" },
        { uri: "https://no.test", match: 5 },
        { uri: "http://insecure.test" },
        { uri: "https://other.test:9443/path" },
      ],
    },
  }
  expect(
    readLogins(
      JSON.stringify({
        items: [
          item,
          { ...item, deletedDate: "today" },
          { ...item, archivedDate: "today" },
          { ...item, type: 2 },
        ],
      }),
    ),
  ).toEqual([
    { origin: "https://example.com", username: "me", password: "abc" },
    { origin: "https://other.test:9443", username: "me", password: "abc" },
  ])
})

test("1Password and Bitwarden CSV work with quotes, commas, Unicode, BOM and CRLF", () => {
  expect(
    readLogins(
      '\uFEFFTitle,Url,Username,Password,Notes\r\nMy site,https://site.test/login,résumé,"!""a,b","one\ntwo"\r\n',
    ),
  ).toEqual([
    { origin: "https://site.test", username: "résumé", password: '!"a,b' },
  ])
  expect(
    readLogins(
      "type,login_username,login_password,login_uri\nlogin,user, pass ,https://site.test\nnote,x,y,https://note.test",
    ),
  ).toEqual([
    { origin: "https://site.test", username: "user", password: " pass " },
  ])
})

test("Bitwarden CSV treats the website cell as one nested CSV row, retaining distinct sites", () => {
  const header = "type,login_uri,login_username,login_password\n"
  const row = (uris: string) =>
    'login,"' + uris.replaceAll('"', '""') + '",user,pass'
  expect(readLogins(header + row("https://one.test,https://two.test"))).toEqual(
    [
      { origin: "https://one.test", username: "user", password: "pass" },
      { origin: "https://two.test", username: "user", password: "pass" },
    ],
  )
  expect(
    readLogins(
      header +
        row(
          '"https://one.test/path,https://other.test",https://one.test,https://two.test:8443/login,http://ignored.test',
        ),
    ),
  ).toEqual([
    { origin: "https://one.test", username: "user", password: "pass" },
    { origin: "https://two.test:8443", username: "user", password: "pass" },
  ])
  for (const value of [
    '"https://one.test',
    "https://one.test\nhttps://two.test",
    "https://one.test\r\nhttps://two.test",
  ]) {
    expect(() => readLogins(header + row(value))).toThrow()
  }
})

test("A comma inside a Bitwarden URL cannot authorize a new site", () => {
  const load = (field: string) =>
    readLogins(
      'login_uri,login_username,login_password\n"' + field + '",user,pass',
    ).map((e) => e.origin)
  for (const suffix of [
    "/login?from=home",
    "/login",
    "?next=",
    "#section",
    "/",
  ]) {
    expect(load("https://one.test" + suffix + ",https://other.test")).toEqual([
      "https://one.test",
    ])
  }
  expect(
    load("https://one.test,https://two.test/profile,https://other.test"),
  ).toEqual(["https://one.test", "https://two.test"])
  expect(
    load(
      '""https://one.test/login?from=home,https://other.test"",https://two.test',
    ),
  ).toEqual(["https://one.test", "https://two.test"])
})

test("unsupported, corrupt and ambiguous source files never yield accounts", () => {
  for (const source of [
    "",
    '{ "encrypted":true,"items":[]}',
    'url,username,password\nhttps://s.test,a,"unclosed',
    "login_uri,login_username,login_password,archivedDate\nhttps://s.test,a,p,today",
    'url,username,password\n"https://one.test,https://two.test",me,p',
    "url,username,password,password\nhttps://s.test,b,c,d",
    "URL,Username,Password\nhttps://me:abc@site.test/,u,p",
    "{}",
    "bad\n1",
    "x".repeat(4 * 1024 * 1024 + 1),
  ])
    expect(() => readLogins(source)).toThrow()
})
