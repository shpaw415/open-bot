import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Isolate the module-level DATA_DIR and use only a stand-in Docker CLI.
function fixture(script: string) {
  const dir = mkdtempSync(join(tmpdir(), "reset-test-"))
  try {
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh
case "$1 $2" in
  'volume ls')
    if [ -f "$DATA_DIR/managed" ]; then echo ob-home-test; fi ;;
  'volume inspect')
    if [ -f "$DATA_DIR/managed" ]; then echo '[{"Driver":"local","Options":{"o":"bind"}}]'; exit 0; fi
    if [ -f "$DATA_DIR/fail" ]; then echo unavailable >&2; exit 1; fi ;;
  'run --rm')
    if [ "$3" = -i ]; then /bin/cat >> "$DATA_DIR/restored"; else echo archive; fi ;;
  *) echo "$*" >> "$DATA_DIR/actions" ;;
esac`,
      { mode: 0o755 },
    )
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
      import assert from 'node:assert/strict'
      import {existsSync, readFileSync, readdirSync} from 'node:fs'
      import {backupRoot, createBackup, pruneLocalBackups, deleteBackup, withRestoreSource} from './backup'
      import {restoreDesktopVolumes, resetDesktop, startFactoryReset} from './reset'
      let paused = 0, cancelled = 0
      const db = {
        chrome: {list:()=>[],bindings:()=>[],unfinished:()=>[]},
        assertLocalBackup() {},
        clearThreadDeletion(id) {assert.equal(id, "test"); cancelled++},
        atomic(fn) { return fn() }, workers: {pause(id) {assert.equal(id,"test"); paused++}},
        getSetting: key => key === 'desktop_disk_policy' ? null : JSON.stringify({keepLocal:1}), setSetting() {},
        userById: () => ({email:'test@example.org'}), desktopUserIds: () => ['test'],
        close() {throw Error('unexpected close')}
      }
      const opts = {db, trigger:'manual', userIds:['test'], includeControlDb:false}
      const source = '20200101T000000Z-aaaa'
      const dir = process.env.DATA_DIR
      ${script}
      console.log('passed')
    `,
      ],
      {
        cwd: import.meta.dir,
        env: { DATA_DIR: dir, PATH: dir },
        timeout: 4000,
      },
    )
    expect(result.stderr.toString()).toBe("")
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString().trim()).toBe("passed")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("keepLocal=1 retains source through extraction and releases it afterward", () => {
  fixture(`
    await createBackup({...opts,id:source})
    await withRestoreSource(source,async()=>{
      assert.equal(deleteBackup(source),false)
    })
    await restoreDesktopVolumes(db,'test',source,{backup:true})
    assert.equal(paused,1)
    assert.equal(cancelled,1)
    assert.match(readFileSync(dir+'/restored','utf8'), /archive/)
    assert.equal(readdirSync(backupRoot()).length,2)
    assert.deepEqual(pruneLocalBackups(1),[source])
  `)
})

test("skipping the local backup cannot reset a registered fleet", () => {
  fixture(`
    db.assertLocalBackup=()=>{ throw Error("Registered fleet") }
    await assert.rejects(resetDesktop(db,"test",{backup:false}), /Registered fleet/)
    const op=startFactoryReset(db,{emit(){}},'test',{backup:false})
    await Bun.sleep(5)
    assert.equal(op.state,'failed')
    assert.match(op.error,/Registered fleet/)
    assert.equal(existsSync(dir+'/actions'), false)
  `)
})

test("registration during factory cleanup prevents deletion of control data", () => {
  fixture(`
    const {factoryResetControl}=await import('./reset')
    db.desktopUserIds=()=>[]
    db.assertLocalBackup=()=>{
      if(existsSync(dir+'/actions')) throw Error('Registered fleet')
    }
    await assert.rejects(factoryResetControl(db),/Registered fleet/)
  `)
})

test("busy backup blocks reset, factory reset and restore before desktop actions", () => {
  fixture(`
    const pending = createBackup({...opts,id:source})
    const op = startFactoryReset(db,{emit(){}},'test',{backup:true})
    await Promise.all([
      assert.rejects(resetDesktop(db,'test',{backup:true}), /already running/),
      assert.rejects(restoreDesktopVolumes(db,'test',source,{backup:true}), /already running/),
      pending
    ])
    assert.equal(op.state,'failed')
    assert.match(op.error,/already running/)
    assert(!existsSync(dir+'/actions'))
  `)
})

test("failed volume inspection aborts the requested backup before mutation", () => {
  fixture(`
    await createBackup({...opts,id:source})
    await Bun.write(dir+'/fail','yes')
    await assert.rejects(restoreDesktopVolumes(db,'test',source,{backup:true}), /unavailable/)
    await assert.rejects(resetDesktop(db,'test',{backup:true}), /unavailable/)
    assert.equal(cancelled,0)
    assert(!existsSync(dir+'/actions'))
    assert.deepEqual(pruneLocalBackups(0),[source])
  `)
})

test("overlapping control DB restore fails fast without wiping already-staged media", () => {
  fixture(`
    import { mkdirSync, writeFileSync } from "node:fs"
    import { startControlDbRestore, opState } from "./reset.ts"
    writeFileSync(dir + "/open-bot.sqlite.restore", "already-staged")
    mkdirSync(dir + "/media-vault.restore", { recursive: true })
    writeFileSync(dir + "/media-vault.restore/keep.bin", "precious")
    const op = startControlDbRestore(db, { emit() {} }, "test", source)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(opState(op.id)?.state, "failed")
    assert.match(opState(op.id)?.error ?? "", /already pending/i)
    assert.equal(existsSync(dir + "/media-vault.restore/keep.bin"), true)
  `)
})

test("managed storage blocks desktop reset, factory reset and restore before any writes", () => {
  fixture(`
    const {factoryResetControl}=await import('./reset')
    await createBackup({...opts,id:source})
    await Bun.write(dir+'/managed','yes')
    await assert.rejects(resetDesktop(db,"test",{backup:false}), /managed storage/)
    await assert.rejects(factoryResetControl(db), /managed storage/)
    await assert.rejects(restoreDesktopVolumes(db,"test",source,{backup:false}), /managed storage/)
    assert.equal(cancelled,0)
    assert.equal(paused,0)
    assert(!existsSync(dir+'/actions'))
    assert(!existsSync(dir+'/restored'))
  `)
})
