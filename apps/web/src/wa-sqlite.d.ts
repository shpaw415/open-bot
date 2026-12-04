declare module "wa-sqlite/dist/wa-sqlite-async.mjs" {
  export default function init(options?: { locateFile: (name: string) => string }): Promise<any>
}
declare module "wa-sqlite/src/examples/IDBBatchAtomicVFS.js" {
  export const IDBBatchAtomicVFS: { new(name: string): SQLiteVFS }
}
