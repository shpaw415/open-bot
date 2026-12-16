import { join } from "node:path"
import ts from "typescript"
import { configPath, parseRoute, workspacePath } from "../apps/web/src/routes"
import { dashboardMap } from "../packages/plugin-kit/src/tour-map"
import { pages } from "../packages/plugin-kit/src/tours"

const root = join(import.meta.dir, "..")
const errors: string[] = []
const bindings = new Map<string, string[]>()
let actionable = 0
let untagged = 0
let bindingCount = 0

async function parse(file: string) {
  const text = await Bun.file(join(root, file)).text()
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
}

function location(node: ts.Node) {
  const source = node.getSourceFile()
  const { line } = source.getLineAndCharacterOfPosition(node.getStart())
  return `${source.fileName}:${line + 1}`
}

// Only follow possible values, never strings in the condition itself.
function alternatives(node: ts.Node): ts.Node[] {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return alternatives(node.expression)
  }
  if (ts.isConditionalExpression(node)) {
    return [...alternatives(node.whenTrue), ...alternatives(node.whenFalse)]
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return alternatives(node.right)
    }
    if (
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionToken
    ) {
      return [...alternatives(node.left), ...alternatives(node.right)]
    }
  }
  return [node]
}

function recordBinding(site: ts.Node, value: ts.Node | undefined) {
  const names = new Set<string>()
  if (!value) errors.push(`${location(site)}: missing tour target`)
  for (const node of value ? alternatives(value) : []) {
    if (ts.isStringLiteralLike(node)) {
      if (node.text !== "page" && node.text !== "plugin.settings") {
        names.add(node.text)
      }
    } else if (
      !(
        ts.isTemplateExpression(node) && node.head.text.startsWith("preview.")
      ) &&
      !(ts.isIdentifier(node) && node.text === "undefined") &&
      node.kind !== ts.SyntaxKind.NullKeyword &&
      node.kind !== ts.SyntaxKind.FalseKeyword
    ) {
      errors.push(
        `${location(node)}: cannot resolve tour target ${node.getText()}`,
      )
    }
  }
  for (const name of names) {
    const sites = bindings.get(name) ?? []
    sites.push(location(site))
    bindings.set(name, sites)
    bindingCount++
  }
}

function isTourCall(node: ts.Node): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "tourTarget"
  )
}

const actionTag =
  /^(button|input|textarea|select|summary|Button|IconButton|TextField|Select|Switch|Checkbox|Radio|MenuItem)$/

function visit(node: ts.Node) {
  if (isTourCall(node)) recordBinding(node, node.arguments[0])
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    let action = actionTag.test(node.tagName.getText())
    let tagged = false
    for (const attr of node.attributes.properties) {
      if (ts.isJsxSpreadAttribute(attr)) {
        if (alternatives(attr.expression).some(isTourCall)) tagged = true
        continue
      }
      const key = attr.name.getText()
      if (key === "onClick" || key === "href") action = true
      if (key !== "data-ob-tour") continue
      tagged = true
      const init = attr.initializer
      recordBinding(
        attr,
        init && ts.isJsxExpression(init) ? init.expression : init,
      )
    }
    if (action) {
      actionable++
      if (!tagged) untagged++
    }
  }
  ts.forEachChild(node, visit)
}

const files = [...new Bun.Glob("apps/web/src/**/*.tsx").scanSync(root)]
  .filter((file) => !/(?:\.(test|spec)\.tsx$|\/__tests__\/)/.test(file))
  .sort()
for (const file of files) visit(await parse(file))

for (const [name, sites] of bindings) {
  if (!dashboardMap.has(name)) {
    errors.push(`${name}: missing metadata (${sites.join(", ")})`)
  }
  // The compact and expanded navigation entries are mutually exclusive.
  if (sites.length > (name === "nav.help" ? 2 : 1)) {
    errors.push(`${name}: duplicate bindings (${sites.join(", ")})`)
  }
}

// Object spreads can silently overwrite a key before dashboardMap is built.
const declarations = new Map<string, string>()
const mapNames = new Set(["dashboardControls", "configTargets"])
for (const file of ["tour-map.ts", "config-tour-map.ts"]) {
  const source = await parse(`packages/plugin-kit/src/${file}`)
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const decl of statement.declarationList.declarations) {
      if (!decl.initializer || !mapNames.has(decl.name.getText())) continue
      const [object] = alternatives(decl.initializer)
      if (!ts.isObjectLiteralExpression(object)) continue
      for (const prop of object.properties) {
        if (!prop.name) continue
        const name = ts.isStringLiteralLike(prop.name)
          ? prop.name.text
          : prop.name.getText()
        const previous = declarations.get(name)
        if (previous) {
          errors.push(
            `${name}: duplicate metadata (${previous}, ${location(prop)})`,
          )
        }
        declarations.set(name, location(prop))
      }
    }
  }
}

// The router accepts aliases and extra segments; require canonical tour URLs.
function validRoute(page: string) {
  if (typeof page !== "string") return false
  const [path] = page.split("?")
  const { route, redirect } = parseRoute(path, [])
  if (redirect || route.view === "not-found") return false
  if (
    page !== path &&
    page !== "/admin?tab=team" &&
    page !== "/automations?job=new"
  ) {
    return false
  }
  if (route.view === "home") return path === "/"
  if (route.view === "config") return path === configPath(route.tab)
  if (route.view === "workspace") return path === workspacePath(route.tab)
  return path === `/${route.view}`
}

const allowed = new Set(pages)
if (allowed.size !== pages.length) errors.push("Duplicate tour page")
if (allowed.has("/admin")) allowed.add("/admin?tab=team")
for (const page of allowed) {
  if (!validRoute(page)) errors.push(`Invalid dashboard route: ${page}`)
}

const resolved = new Set<string>()
const stack: string[] = []
let dependencies = 0
function checkDependencies(name: string) {
  if (resolved.has(name)) return
  const start = stack.indexOf(name)
  if (start !== -1) {
    errors.push(
      `Dependency cycle: ${[...stack.slice(start), name].join(" -> ")}`,
    )
    return
  }
  stack.push(name)
  const requires = dashboardMap.get(name)?.requires
  if (requires !== undefined && !Array.isArray(requires)) {
    errors.push(`${name}: invalid requires list`)
  } else {
    const seen = new Set<string>()
    for (const required of requires ?? []) {
      dependencies++
      if (seen.has(required)) {
        errors.push(`${name}: duplicate prerequisite ${required}`)
      }
      seen.add(required)
      if (!dashboardMap.has(required)) {
        errors.push(`${name}: unknown prerequisite ${required}`)
      } else checkDependencies(required)
    }
  }
  stack.pop()
  resolved.add(name)
}

const controlPages = new Set<string>()
let navigations = 0
for (const [name, control] of dashboardMap) {
  if (!bindings.has(name)) errors.push(`${name}: missing TSX binding`)
  for (const key of ["purpose", "behavior"] as const) {
    if (typeof control[key] !== "string" || !control[key].trim()) {
      errors.push(`${name}: missing ${key} metadata`)
    }
  }
  if (
    !["click", "input", "observe", "select", "toggle"].includes(control.action)
  ) {
    errors.push(`${name}: invalid action metadata: ${control.action}`)
  }
  if (!["none", "write", "sensitive", "destructive"].includes(control.risk)) {
    errors.push(`${name}: invalid risk metadata: ${control.risk}`)
  }
  controlPages.add(control.page)
  if (!allowed.has(control.page)) {
    errors.push(`${name}: invalid page ${control.page}`)
  }
  if (control.navigates !== undefined) {
    navigations++
    if (!allowed.has(control.navigates)) {
      errors.push(`${name}: invalid navigates ${control.navigates}`)
    }
  }
  checkDependencies(name)
}

console.log(
  `Tour audit: ${dashboardMap.size} controls on ${controlPages.size} pages, ${bindingCount} TSX bindings (${bindings.size} unique targets) across ${files.length} files`,
)
console.log(
  `${allowed.size} routes, ${navigations} navigations, ${dependencies} prerequisites, ${errors.length} errors`,
)
console.log(
  `Informational: approximately ${untagged} of ${actionable} actionable JSX elements lack a direct tour tag.`,
)
for (const error of errors) console.error(`- ${error}`)
if (errors.length) process.exitCode = 1
