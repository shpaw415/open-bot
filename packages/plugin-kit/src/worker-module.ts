// Bun-only. Keep the compiler out of the browser and the manifest parser.
import { REVIEW_PAYLOAD_FILE_CHARS } from "./manifest"

// Parse only the frozen bytes. Never load a project config, resolve a module
// from the checkout, invoke a macro or evaluate the handler.
export function checkWorkerModule(source: string, bytes: Buffer) {
  if (bytes.length > REVIEW_PAYLOAD_FILE_CHARS * 4)
    throw new Error("Worker entry exceeds review limits")
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  if (text.length > REVIEW_PAYLOAD_FILE_CHARS || text.includes("\0"))
    throw new Error("Expected a bounded Worker text module")
  // The desktop ships the same pinned compiler as the repository.
  const compiler =
    import.meta.dir === "/opt/open-bot"
      ? "/opt/open-bot/ts/node_modules/typescript"
      : "typescript"
  const ts: typeof import("typescript") = require(compiler)
  const module = ts.createSourceFile(source, text, ts.ScriptTarget.Latest)
  const visit = (node: import("typescript").Node) => {
    if (
      ts.isImportDeclaration(node) ||
      ts.isImportEqualsDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      node.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node) && node.text === "require")
    )
      throw new Error(
        "Worker entry must be a single offline module without imports",
      )
    ts.forEachChild(node, visit)
  }
  visit(module)
  const handler = module.statements.some(
    (statement) =>
      (ts.isFunctionDeclaration(statement) &&
        !!statement.body &&
        !statement.asteriskToken &&
        statement.modifiers?.some(
          (m) => m.kind === ts.SyntaxKind.DefaultKeyword,
        )) ||
      (ts.isExportAssignment(statement) &&
        !statement.isExportEquals &&
        (ts.isArrowFunction(statement.expression) ||
          (ts.isFunctionExpression(statement.expression) &&
            !statement.expression.asteriskToken))),
  )
  if (!handler)
    throw new Error("Worker entry must directly export a default function")
  const scan = new Bun.Transpiler({
    loader: source.endsWith(".ts") ? "ts" : "js",
  }).scan(text)
  if (
    scan.imports.length ||
    scan.exports.length !== 1 ||
    scan.exports[0] !== "default"
  )
    throw new Error("Worker entry needs one default export and no imports")
}
