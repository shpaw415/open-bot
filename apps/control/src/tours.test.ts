import {test,expect} from 'bun:test'
import {openDatabase,type User} from '@open-bot/db'
import {handleTours,stats} from './tours'
import {parseTour,type Progress} from '../../../packages/plugin-kit/src/tours'
import stock from '../../../examples/stock-dashboard/tour.json'

test('plugin tour targets stay in declared app tabs or approved host points',()=>{
  const parse=(page:string,target:string)=>parseTour({...stock,steps:[{...stock.steps[1],page,target}]},'plugins','stock',['stock'])
  expect(parse('app:stock/history','#title').steps[0].page).toBe('/stock:stock?obpath=%2Fhistory')
  for(const [page,target] of [['app:other','page'],['/admin','page'],['/chat','#title'],['app:stock/..','page']])expect(()=>parse(page,target)).toThrow()
  expect(()=>parseTour({...stock,steps:[{...stock.steps[2],next:'chat'}]},'personal')).toThrow()
})

test('preferences, claims and progress survive reload for one user only; publication needs admin session',async()=>{
  const db=openDatabase(':memory:')
  const user:User={id:'alice',role:'admin',email:'a@example.org',createdAt:1,disabled:false,passwordHash:'',mustChangePassword:false}
  const other:User={...user,id:'bob',email:'b@example.org',role:'user'}
  db.createUser(user);db.createUser(other)
  const url=new URL('http://localhost/api/tours')
  const call=(who:User,body?:object,agent=false)=>handleTours(new Request(url,body?{method:'POST',body:JSON.stringify(body)}:{}),url,db,who,agent)
  const publication={op:'org',tour:{id:'hello',title:'Team',version:1,steps:[stock.steps[2]]}}
  expect((await call(other,publication)).status).toBe(403)
  expect((await call(user,publication,true)).status).toBe(403)
  expect((await call(user,publication)).ok).toBe(true)
  const key='org.hello@1'
  for(const claimed of [true,false])expect(await (await call(other,{op:'seen',key})).json()).toEqual({claimed})
  const update={op:'progress',key,step:'chat',mode:'guide',status:'paused'}
  expect((await call(other,{...update,step:'unknown'})).status).toBe(400)
  expect((await call(other,update)).ok).toBe(true)
  expect((await call(other,{op:'auto',auto:false})).ok).toBe(true)
  const next=await (await call(other)).json()
  expect(next.auto).toBe(false)
  expect(next.progress[key].step).toBe('chat')
  expect(next.tours.some((x:{group:string})=>x.group==='admin')).toBe(false)
  expect((await (await call(user)).json()).progress).toEqual({})
  expect((await (await call(other,undefined,true)).json()).progress).toBeUndefined()
  db.deleteUser(other.id)
  expect(db.getSetting('tour:bob')).toBeNull()
})

test('anonymous summary omits small cohorts and ignores pauses',()=>{
  const group=(status:Progress['status'])=>Array<Progress>(5).fill({step:'first',mode:'guide',status})
  expect(stats([...group('completed'),...group('paused')])).toBeNull()
  expect(stats([...group('completed'),...group('paused'),...group('ended')])).toEqual({rate:50,exits:{first:5}})
})

function tourValidator() {
  const db = openDatabase(":memory:")
  const user: User = {
    id: "alice",
    role: "user",
    email: "a@example.org",
    createdAt: 1,
    disabled: false,
    passwordHash: "",
    mustChangePassword: false,
  }
  db.createUser(user)
  const url = new URL("http://localhost/api/tours")
  const validate = (body: object) =>
    handleTours(
      new Request(url, {
        method: "POST",
        body: JSON.stringify({ op: "validate", ...body }),
      }),
      url,
      db,
      user,
      true,
    )
  return { db, validate }
}

test("validate distinguishes an unknown personal page from an unknown control", async () => {
  const { validate } = tourValidator()
  const check = (page: string, target?: string) =>
    validate({
      tour: { ...stock, steps: [{ ...stock.steps[2], page, target }] },
    })
  const badPage = await check("/bogus")
  expect(badPage.status).toBe(400)
  expect((await badPage.json()).error).toContain(
    'Invalid tour step 1 (id "chat"): page "/bogus" is not a registered page',
  )
  const badTarget = await check("/chat", "bogus")
  expect(badTarget.status).toBe(400)
  expect((await badTarget.json()).error).toContain(
    'Invalid tour step 1 (id "chat"): target "bogus" is not a registered control',
  )
  expect((await check("/chat")).ok).toBe(true)
})

test("validate checks a plugin tour as the installer does, and says why a bare validate refuses it", async () => {
  const { db, validate } = tourValidator()
  const plugin = { id: "stock-dashboard", tabs: ["stock"] }
  const scoped = await validate({ tour: stock, plugin })
  expect(scoped.status).toBe(200)
  expect(await scoped.json()).toEqual({
    id: "plugin.stock-dashboard.inventory",
  })
  expect(db.getSetting("tour_custom:alice")).toBeNull()
  expect((await validate({ op: "create", tour: stock, plugin })).status).toBe(
    400,
  )
  expect(db.getSetting("tour_custom:alice")).toBeNull()
  const bare = await validate({ tour: stock })
  expect(bare.status).toBe(400)
  const why = (await bare.json()).error as string
  expect(why).toContain(
    'Invalid tour step 1 (id "item"): page "app:stock" requires a plugin tour',
  )
  expect(why).toContain("--plugin DIR")
  const missing = await validate({
    tour: stock,
    plugin: { id: "stock-dashboard", tabs: ["other"] },
  })
  expect(missing.status).toBe(400)
  expect((await missing.json()).error).toContain(
    '"app:stock" is not an app tab of this plugin',
  )
  for (const bad of [
    { id: "Bad Id", tabs: [] },
    { id: "stock-dashboard" },
    { id: "stock-dashboard", tabs: [1] },
    { id: "stock-dashboard", tabs: ["stock", "stock"] },
    { id: "stock-dashboard", tabs: ["stock", "bad tab"] },
    null,
  ])
    expect((await validate({ tour: stock, plugin: bad })).status).toBe(400)
})

test("a refused step names its id, its field and the rule", () => {
  const step = stock.steps[2]
  const parse = (
    patch: object,
    group: "plugins" | "personal" = "plugins",
    steps: object[] = [{ ...step, ...patch }],
  ) =>
    parseTour(
      { ...stock, steps },
      group,
      group === "plugins" ? "stock" : undefined,
      ["stock"],
    )
  const refused = (
    patch: object,
    expected: string,
    group: "plugins" | "personal" = "plugins",
  ) =>
    expect(() => parse(patch, group)).toThrow(
      `Invalid tour step 1 (id "chat"): ${expected}`,
    )
  refused({ title: "" }, "title must be non-empty text")
  refused({ description: 7 }, "description must be non-empty text")
  refused({ page: "" }, "page must be non-empty text")
  refused(
    { page: "/automations" },
    'page "/automations" must be app:<tab-id>[/path]',
  )
  refused(
    { page: "app:other" },
    'page "app:other" is not an app tab of this plugin',
  )
  refused(
    { page: "app:stock/a b" },
    'page "app:stock/a b" — a path after app:<tab>',
  )
  refused(
    { target: "#x" },
    'target "#x" must be "page", "chat.write" or "plugin.settings"',
  )
  refused(
    { targets: ["a", "b", "c", "d", "e", "f"] },
    "targets must be an array of at most 5",
  )
  refused({ highlight: "glow" }, "highlight must be one of circle")
  refused({ advance: "soon" }, "advance must be one of next")
  refused({ when: "tablet" }, "when must be one of mobile")
  refused({ ms: 100 }, "ms must be an integer of 500–120000")
  refused(
    { callback: "save" },
    'callback must be a lowercase slug on an "app:<tab>" step',
  )
  refused({ navigate: "sometimes" }, 'navigate must be "auto" or "manual"')
  refused({ open: "account" }, "open is not allowed in a plugin tour")
  refused({ targets: ["page", "bad"] }, 'targets[1] "bad" must be')
  refused({ split: "/apps" }, "split is not allowed in a plugin tour")
  refused({ action: "" }, "action must be non-empty text")
  refused({ sample: 1 }, "sample must be non-empty text")
  refused({ code: 1 }, "code must be non-empty text")
  refused({ video: "file:" }, "video must be an HTTPS URL")
  refused({ optional: "yes" }, "optional must be true or false")
  refused({ restrict: "yes" }, "restrict must be true or false")
  refused(
    { alternate: "missing" },
    'alternate "missing" must be the id of a later step',
  )
  refused({ arrow: "yes" }, "arrow must be true or false")
  refused(
    { image: "http://example.org/a.png" },
    "image must be an HTTPS URL (https://)",
  )
  refused({ next: "missing" }, 'next "missing" must be the id of a later step')
  refused({ thread: "ses_a" }, "thread is only allowed in a personal tour")
  expect(() => parse({}, "plugins", [{ ...step }, { ...step }])).toThrow(
    'Invalid tour step 2 (id "chat"): id "chat" is already the id of an earlier step',
  )
  // A step with no usable id is still located by its position and field.
  expect(() => parse({ id: "Bad Id" })).toThrow(
    'Invalid tour step 1: id "Bad Id" must be a lowercase slug',
  )
  expect(() => parse({ id: undefined })).toThrow(
    "Invalid tour step 1: id must be a lowercase slug",
  )
})

test("a step written with slug is told the key is id, and an unknown step key is refused by name", () => {
  const { id: _, ...noId } = stock.steps[2]
  const parse = (step: object) =>
    parseTour({ ...stock, steps: [step] }, "plugins", "stock", ["stock"])
  expect(() => parse({ ...noId, slug: "chat" })).toThrow(
    'Invalid tour step 1: id is missing — the key is "id", not "slug"',
  )
  expect(() => parse({ ...stock.steps[2], slug: "chat" })).toThrow(
    'Invalid tour step 1 (id "chat"): slug is not a step field — the key is "id"',
  )
  expect(() => parse({ ...stock.steps[2], colour: "red" })).toThrow(
    'Invalid tour step 1 (id "chat"): colour is not a step field',
  )
  const { title, ...withoutTitle } = stock.steps[2]
  expect(() => parse({ ...withoutTitle, titel: title })).toThrow(
    'Invalid tour step 1 (id "chat"): titel is not a step field',
  )
  expect(parse(stock.steps[2]).steps[0].id).toBe("chat")
})
