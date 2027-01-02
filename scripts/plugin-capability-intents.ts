import { posix } from "node:path"
import type ts from "typescript"
import {
  type IntentFacts,
  maxReceivers,
} from "../packages/plugin-kit/src/creator-capabilities"
import {
  type IntentKind,
  isIntentKind,
  validateIntentHandlerSpec,
} from "../packages/plugin-kit/src/intents"

// Parse only bytes already read by the bounded file reader. No Program,
// resolution host, project configuration, runtime evaluation or generated JS.
export function inspectIntents(
  files: ReadonlyMap<string, string | undefined>,
  react = false,
): IntentFacts {
  const result: IntentFacts = { incoming: [], outgoing: [], partial: false }
  if (!files.size) return result
  const compiler =
    import.meta.dir === "/opt/open-bot"
      ? "/opt/open-bot/ts/node_modules/typescript"
      : "typescript"
  const t: typeof ts = require(compiler)
  type Unit = {
    file: ts.SourceFile
    constants: Map<string, ts.Expression>
    exports: Set<string>
    imports: Map<string, [string, string]>
    ambiguous: Set<string>
  }
  const units = new Map<string, Unit>()
  for (const [name, text] of files) {
    if (text === undefined) {
      result.partial = true
      continue
    }
    const file = t.createSourceFile(name, text, t.ScriptTarget.Latest)
    if (
      (file as ts.SourceFile & { parseDiagnostics: unknown[] }).parseDiagnostics
        .length
    ) {
      result.partial = true
      continue
    }
    const unit: Unit = {
      file,
      constants: new Map(),
      exports: new Set(),
      imports: new Map(),
      ambiguous: new Set(),
    }
    units.set(name, unit)
    for (const s of file.statements) {
      if (
        t.isVariableStatement(s) &&
        s.declarationList.flags & t.NodeFlags.Const
      ) {
        for (const d of s.declarationList.declarations) {
          if (!t.isIdentifier(d.name) || !d.initializer) continue
          unit.constants.set(d.name.text, d.initializer)
          if (s.modifiers?.some((m) => m.kind === t.SyntaxKind.ExportKeyword))
            unit.exports.add(d.name.text)
        }
      }
      if (
        !t.isImportDeclaration(s) ||
        !t.isStringLiteral(s.moduleSpecifier) ||
        !s.moduleSpecifier.text.startsWith(".") ||
        s.importClause?.isTypeOnly
      )
        continue
      const bindings = s.importClause?.namedBindings
      if (!bindings || !t.isNamedImports(bindings)) continue
      const base = posix.join(posix.dirname(name), s.moduleSpecifier.text)
      // Follow plugin-build's resolveLocal order for React within the
      // declared map. For other runtimes leave competing targets unresolved.
      const candidates = [base, `${base}.tsx`, `${base}.ts`]
      if (/\.jsx?$/.test(base)) {
        const stem = base.slice(0, base.lastIndexOf("."))
        candidates.push(`${stem}.ts`, `${stem}.tsx`)
      }
      candidates.push(
        posix.join(base, "index.tsx"),
        posix.join(base, "index.ts"),
      )
      if (!react)
        candidates.push(
          `${base}.js`,
          `${base}.jsx`,
          posix.join(base, "index.js"),
          posix.join(base, "index.jsx"),
        )
      const matches = candidates.filter(
        (k) => files.has(k) && (!react || /\.tsx?$/.test(k)),
      )
      const target = react || matches.length === 1 ? matches[0] : undefined
      if (target)
        for (const b of bindings.elements)
          if (!b.isTypeOnly)
            unit.imports.set(b.name.text, [
              target,
              (b.propertyName ?? b.name).text,
            ])
    }
    // Resolve only unambiguous top-level constants. A second binding
    // anywhere in this file can shadow a reference in a nested call.
    function recordBindings(n: ts.Node) {
      if (
        t.isParameter(n) ||
        t.isBindingElement(n) ||
        t.isVariableDeclaration(n) ||
        t.isClassDeclaration(n) ||
        t.isFunctionDeclaration(n) ||
        t.isFunctionExpression(n) ||
        t.isClassExpression(n) ||
        t.isEnumDeclaration(n)
      ) {
        if (
          n.name &&
          t.isIdentifier(n.name) &&
          !(
            t.isVariableDeclaration(n) &&
            n.initializer &&
            unit.constants.get(n.name.text) === n.initializer
          )
        )
          unit.ambiguous.add(n.name.text)
      }
      t.forEachChild(n, recordBindings)
    }
    try {
      recordBindings(file)
    } catch {
      result.partial = true
      units.delete(name)
    }
  }
  const sent = new Set<IntentKind>()
  const seen = new Set<string>()
  let budget = 12000
  function literal(
    unit: Unit,
    node: ts.Expression | undefined,
    depth = 0,
    request = false,
  ): unknown {
    if (!node || --budget < 0 || depth > 12) throw Error()
    const read = (n: ts.Expression) => literal(unit, n, depth + 1)
    if (
      t.isParenthesizedExpression(node) ||
      t.isAsExpression(node) ||
      t.isSatisfiesExpression(node)
    )
      return literal(unit, node.expression, depth + 1, request)
    if (!request && t.isStringLiteralLike(node) && node.text.length <= 256)
      return node.text
    if (
      !request &&
      t.isArrayLiteralExpression(node) &&
      node.elements.length <= 16
    )
      return node.elements.map(read)
    if (t.isObjectLiteralExpression(node) && node.properties.length <= 16) {
      const value: Record<string, unknown> = Object.create(null)
      for (const p of node.properties) {
        if (
          (!t.isPropertyAssignment(p) && !t.isShorthandPropertyAssignment(p)) ||
          (!t.isIdentifier(p.name) && !t.isStringLiteral(p.name)) ||
          Object.hasOwn(value, p.name.text)
        )
          throw Error()
        if (request && p.name.text !== "intent") {
          value[p.name.text] = true // Check only the shape. Never traverse payloads.
          continue
        }
        value[p.name.text] = read(
          t.isPropertyAssignment(p) ? p.initializer : p.name,
        )
      }
      if (!request) return { ...value }
      const keys = Object.keys(value)
      if (value.intent === "data.pick") {
        if (
          !value.returns ||
          keys.some(
            (k) => !["intent", "prompt", "returns", "target"].includes(k),
          )
        )
          throw Error()
      } else if (
        !!value.payload === !!value.offers ||
        keys.some(
          (k) =>
            !["intent", "payload", "offers", "returns", "target"].includes(k),
        ) ||
        (value.intent === "data.convert" && !value.returns) ||
        (value.returns &&
          value.intent !== "data.convert" &&
          value.intent !== "data.edit")
      )
        throw Error()
      return value.intent
    }
    if (t.isIdentifier(node)) {
      if (unit.ambiguous.has(node.text)) throw Error()
      const ref = unit.imports.get(node.text)
      const target = ref && units.get(ref[0])
      if (ref) {
        if (!target?.exports.has(ref[1]) || target.ambiguous.has(ref[1]))
          throw Error()
        return literal(target, target.constants.get(ref[1]), depth + 1, request)
      }
      return literal(unit, unit.constants.get(node.text), depth + 1, request)
    }
    throw Error()
  }
  function examine(u: Unit, call: ts.CallExpression, action: string) {
    const intent = literal(u, call.arguments[0], 0, action === "request")
    if (!isIntentKind(intent)) throw Error()
    if (action === "request") {
      sent.add(intent)
      return
    }
    if (call.arguments.length !== 3) throw Error()
    const spec = validateIntentHandlerSpec(
      intent,
      literal(u, call.arguments[1]),
    )
    if (!spec.ok) throw Error()
    const row = {
      intent,
      accepts: spec.value.accepts,
      produces: spec.value.produces,
    }
    const key = JSON.stringify(row)
    if (seen.has(key)) return
    if (
      seen.size >= maxReceivers ||
      JSON.stringify(result.incoming).length + key.length > 40000
    )
      throw Error()
    seen.add(key)
    result.incoming.push(row)
  }
  for (const u of units.values()) {
    function visit(n: ts.Node) {
      if (
        t.isCallExpression(n) &&
        t.isElementAccessExpression(n.expression) &&
        t.isPropertyAccessExpression(n.expression.expression) &&
        n.expression.expression.name.text === "apps"
      ) {
        const key = n.expression.argumentExpression
        if (
          !t.isStringLiteralLike(key) ||
          key.text === "handle" ||
          key.text === "request"
        )
          result.partial = true
      }
      if (t.isCallExpression(n) && t.isPropertyAccessExpression(n.expression)) {
        const method = n.expression
        if (
          t.isPropertyAccessExpression(method.expression) &&
          method.expression.name.text === "apps" &&
          (method.name.text === "handle" || method.name.text === "request")
        ) {
          try {
            examine(u, n, method.name.text)
          } catch {
            result.partial = true
          }
        }
      }
      t.forEachChild(n, visit)
    }
    try {
      visit(u.file)
    } catch {
      result.partial = true
    }
  }
  result.outgoing = [...sent].sort()
  return result
}
