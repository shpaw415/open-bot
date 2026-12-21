// Compiler subprocess. No project search, application imports, plugins or
// package resolution. Only the in-memory handler and compiler libraries exist.
import { dirname, join } from "node:path"
import ts from "typescript"

async function check() {
  const { entry, source, site } = JSON.parse(await Bun.stdin.text())
  if (site === true) {
    const { compileModule } = await import("./placement")
    compileModule(entry, source)
  }
  const options: ts.CompilerOptions = {
    strict: true,
    allowJs: true,
    checkJs: true,
    noEmit: true,
    types: [],
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    lib: ["lib.es2022.d.ts"],
    noResolve: true,
  }
  const lib = dirname(ts.getDefaultLibFilePath(options))
  const name = join("/", entry)
  const read = (path: string) => {
    if (path === name) return source
    if (
      dirname(path) === lib &&
      /^lib\.[\w.]+\.d\.ts$/.test(path.slice(lib.length + 1))
    )
      return ts.sys.readFile(path)
    return undefined
  }
  const host: ts.CompilerHost = {
    getSourceFile(path, lang) {
      const text = read(path)
      return text === undefined
        ? undefined
        : ts.createSourceFile(path, text, lang)
    },
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (p) => p,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (path) => read(path) !== undefined,
    readFile: read,
    writeFile: () => {},
  }
  const program = ts.createProgram([name], options, host)
  if (ts.getPreEmitDiagnostics(program).length) process.exit(1)
}
if (import.meta.main) await check()
