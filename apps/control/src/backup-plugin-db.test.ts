import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Isolate DATA_DIR, Docker, and the real SQLite child processes.
function fixture(script: string) {
  const dir = mkdtempSync(join(tmpdir(), "backup-plugin-"))
  try {
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh
case "$1 $2" in
  'volume create') echo restore >> "$DATA_DIR/mutations" ;;
  'run --rm') if [ "$3" = -i ]; then /bin/cat >/dev/null; else echo archive; fi ;;
esac`,
      { mode: 0o755 },
    )
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
      import assert from 'node:assert/strict'
      import {Database} from 'bun:sqlite'
      import {existsSync,writeFileSync,mkdirSync,readFileSync} from 'node:fs'
      import {createBackup,backupRoot,restoreUserVolumes,restoreControlDbSnapshot,applyPendingRestore} from './backup'
      import {pluginDatabasePath,sharedPluginDbDir,handlePluginDb,stopPluginDatabases} from './plugin-db'
      const dir=process.env.DATA_DIR, user='alice', id='20260101T000000Z-abcd'
      const database={tables:[{name:'notes',columns:[{name:'id',type:'integer',primaryKey:true}]}]}
      const db={getSetting:()=>null,setSetting(){},userById:()=>({email:'test@example.com'}),
        installedPlugin:()=>({enabled:true,manifest:{dashboard:{database}}})}
      const opts={id,db,userIds:[user],trigger:'manual',includeControlDb:false}
      const path=pluginDatabasePath(user,'notes')
      const save=m=>writeFileSync(backupRoot()+'/'+id+'/manifest.json',JSON.stringify(m))
      async function api(action,binding,body){
        const url=new URL('http://test/api/plugins/db/notes/'+action)
        const req=new Request(url,{headers:binding?{'x-open-bot-db-binding':binding}:{},method:body?'POST':'GET',body:JSON.stringify(body)})
        return handlePluginDb(req,url,db,{id:user},{emit(){}},()=>user)
      }
      const state=async()=> (await api('state')).json()
      async function push(n){
        const res=await api('push',null,{ops:[{opId:'op'+n,stmts:[{sql:'INSERT INTO notes VALUES (?)',params:[n]}]}]})
        assert.equal(res.status,200,await res.text())
      }
      try { ${script} } finally {stopPluginDatabases()}
      console.log('passed')
    `,
      ],
      {
        cwd: import.meta.dir,
        env: { DATA_DIR: dir, PATH: dir },
        timeout: 8000,
      },
    )
    expect(result.stderr.toString()).toBe("")
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString().trim()).toBe("passed")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("live WAL snapshot replaces later writes, workers and mirror bindings", () => {
  fixture(`
    await push(1)
    const before=await state()
    assert.ok(existsSync(path+'-wal'))
    const m=await createBackup(opts)
    assert.equal(m.users[0].pluginDbs.length,1)
    assert.equal(m.totalBytes,m.users[0].pluginDbs[0].bytes+m.users[0].volumes.reduce((n,v)=>n+v.bytes,0))
    await push(2)
    assert.equal((await state()).cursor,2)
    await restoreUserVolumes(id,user)
    assert.equal((await api('state?access',before.binding)).status,409)
    const restored=await state()
    assert.equal(restored.cursor,1)
    assert.notEqual(restored.binding,before.binding)
    await push(2)
    await restoreUserVolumes(id,user)
    assert.notEqual((await state()).binding,restored.binding)
  `)
})

test("malformed snapshots abort before extraction; legacy preserves and empty clears", () => {
  fixture(`
    const m=await createBackup(opts)
    await push(1)
    const entry=m.users[0]
    assert.deepEqual(entry.pluginDbs,[])
    for (const value of [null,[{pluginId:'../x',file:'../x'}],[{pluginId:'notes',file:'plugin-notes.sqlite.gz',bytes:42}]]) {
      entry.pluginDbs=value
      save(m)
      let stopped=false
      await assert.rejects(restoreUserVolumes(id,user,async()=>{stopped=true}))
      assert.equal(stopped,false)
      assert.ok(!existsSync(dir+'/mutations'))
      assert.equal((await state()).cursor,1)
    }
    delete entry.pluginDbs
    save(m)
    await restoreUserVolumes(id,user)
    assert.equal((await state()).cursor,1)
    entry.pluginDbs=[]
    save(m)
    await restoreUserVolumes(id,user)
    assert.ok(!existsSync(path))
  `)
})

test("shared snapshots are verified and applied only at control restart", () => {
  fixture(`
    const owner=sharedPluginDbDir()+'/'+'a'.repeat(64)
    mkdirSync(owner,{recursive:true})
    const file=owner+'/notes.sqlite'
    const live=new Database(file)
    live.exec('PRAGMA journal_mode=WAL; CREATE TABLE notes(id); INSERT INTO notes VALUES(1)')
    const control=new Database(dir+'/open-bot.sqlite')
    control.exec('CREATE TABLE users(id)')
    control.close()
    const m=await createBackup({...opts,includeControlDb:true})
    live.exec('DELETE FROM notes')
    await restoreUserVolumes(id,user)
    assert.equal(m.sharedPluginDbs.length,1)
    const corrupt=structuredClone(m)
    corrupt.sharedPluginDbs[0].sha256='bad'
    save(corrupt)
    assert.throws(()=>restoreControlDbSnapshot(id),/checksum/)
    assert.equal(applyPendingRestore(),false)
    save(m)
    restoreControlDbSnapshot(id)
    assert.deepEqual(live.query('select * from notes').values(),[])
    live.close()
    assert.equal(applyPendingRestore(),true)
    const after=new Database(file)
    assert.deepEqual(after.query('select * from notes').values(),[[1]])
    after.close()
  `)
})

test("private restore refuses a removed Worker ledger before mutating volumes", () => {
  fixture(`
    await push(1)
    const {workerLedgerId}=await import("./plugin-db")
    const {checkControlLedgers}=await import("./backup-plugin-db")
    const control=dir+"/open-bot.sqlite"
    const sql=new Database(control)
    sql.exec("CREATE TABLE worker_ledgers (installation TEXT PRIMARY KEY,user_id TEXT)")
    const ledger=pluginDatabasePath(user,workerLedgerId("ledger"))
    const dbFile=new Database(ledger)
    dbFile.exec("CREATE TABLE orders(receipt TEXT PRIMARY KEY)")
    dbFile.close()
    assert.throws(()=>checkControlLedgers(control),/ledger inventory changed/)
    sql.run("INSERT INTO worker_ledgers VALUES('ledger',?)",[user])
    checkControlLedgers(control)
    await createBackup(opts)
    const {unlinkSync}=await import("node:fs")
    unlinkSync(ledger)
    await restoreUserVolumes(id,user)
    assert.ok(existsSync(ledger))
    unlinkSync(ledger)
    sql.exec("DELETE FROM worker_ledgers")
    sql.close()
    let stopped=false
    await assert.rejects(restoreUserVolumes(id,user,async()=>{stopped=true}),/ledger inventory changed/)
    assert.equal(stopped,false)
    assert.equal(existsSync(ledger),false)
  `)
})
