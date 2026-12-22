import type { Database } from "bun:sqlite"
import { randomBytes } from "node:crypto"

export type DomainStatus = "pending" | "active" | "renewal-failed" | "suspended"
export type DomainClaim = {
  id: string
  site: string
  host: string
  proof: string
  status: DomainStatus
  createdAt: number
  checkedAt: number
  expiresAt: number
}
type Audit = { at: number; event: string; host: string | null }
const day = 86400000
const freshness = 600000
const unavailable = () => Error("Site or binding unavailable")

const claims = `SELECT d.id,d.site,d.host,d.proof,d.status,d.created_at AS createdAt,
  d.checked_at AS checkedAt,d.expires_at AS expiresAt FROM site_domains d
  JOIN hosted_sites s ON s.id=d.site JOIN users u ON s.owner=u.id
  WHERE u.disabled=0 AND u.must_change_password=0
  AND (d.release_at=0 OR d.release_at>?)`
const grants = `FROM site_viewers v JOIN hosted_sites s ON s.id=v.site
  JOIN users u ON u.id=s.owner JOIN users a ON a.id=v.viewer
  WHERE u.disabled=0 AND u.must_change_password=0 AND a.disabled=0 AND a.must_change_password=0`

export function hostingStore(sql: Database) {
  // A fresh process must verify the domain itself before routing traffic.
  // Opening another connection (for backup, for example) changes no rows.
  const epoch = crypto.randomUUID()
  function owner(user: string, site: string, generation: number) {
    if (
      !Number.isSafeInteger(generation) ||
      !sql
        .query(
          `SELECT 1 FROM hosted_sites s JOIN users u ON s.owner=u.id
       WHERE s.owner=? AND s.id=? AND s.generation=? AND u.disabled=0 AND u.must_change_password=0`,
        )
        .get(user, site, generation)
    )
      throw unavailable()
  }
  function invalidate(site: string) {
    sql.run("UPDATE hosted_sites SET generation=generation+1 WHERE id=?", [
      site,
    ])
  }
  function record(site: string, event: string, host: string | null = null) {
    sql.run("INSERT INTO site_audit(site,at,event,host) VALUES (?,?,?,?)", [
      site,
      Date.now(),
      event,
      host,
    ])
  }
  function domains(site?: string) {
    if (site === undefined)
      return sql
        .query<DomainClaim, [number]>(`${claims} ORDER BY d.checked_at,d.rowid`)
        .all(Date.now())
    return sql
      .query<DomainClaim, [number, string]>(
        `${claims} AND d.site=? ORDER BY d.rowid`,
      )
      .all(Date.now(), site)
  }
  function claim(
    user: string,
    site: string,
    generation: number,
    host: string,
  ): DomainClaim {
    owner(user, site, generation)
    // The gateway additionally checks registrable domains and protected names.
    if (
      host.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,58}[a-z0-9])$/.test(
        host,
      )
    )
      throw unavailable()
    const now = Date.now()
    const expired = sql
      .query<{ site: string; host: string }, [number]>(
        "SELECT site,host FROM site_domains WHERE release_at>0 AND release_at<=?",
      )
      .all(now)
    for (const row of expired) record(row.site, "domain-expire", row.host)
    sql.run("DELETE FROM site_domains WHERE release_at>0 AND release_at<=?", [
      now,
    ])
    // Check in the same immediate transaction as insertion. A parent domain
    // and any of its subdomains cannot belong to separate reservations.
    if (
      sql
        .query(`SELECT 1 FROM site_domains
      WHERE host=? OR host LIKE '%.'||? OR ? LIKE '%.'||host`)
        .get(host, host, host) ||
      sql
        .query("SELECT 1 FROM site_domains WHERE site=? LIMIT 1 OFFSET 3")
        .get(site)
    )
      throw unavailable()
    const id = crypto.randomUUID()
    const proof = randomBytes(32).toString("hex")
    sql.run(
      `INSERT INTO site_domains(id,site,host,proof,status,created_at,checked_at,expires_at,release_at,epoch)
      VALUES(?,?,?,?,'pending',?,0,0,?,'')`,
      [id, site, host, proof, now, now + day],
    )
    invalidate(site)
    record(site, "domain-claim", host)
    return {
      id,
      site,
      host,
      proof,
      status: "pending",
      createdAt: now,
      checkedAt: 0,
      expiresAt: 0,
    }
  }
  function detach(
    user: string,
    site: string,
    generation: number,
    host: string,
  ) {
    owner(user, site, generation)
    if (
      !sql.run("DELETE FROM site_domains WHERE site=? AND host=?", [site, host])
        .changes
    )
      throw unavailable()
    invalidate(site)
    record(site, "domain-detach", host)
  }
  function checked(
    id: string,
    previousCheckedAt: number,
    status: DomainStatus,
    expiresAt: number,
  ) {
    const now = Date.now()
    if (
      !["pending", "active", "suspended", "renewal-failed"].includes(status) ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt < 0
    )
      return false
    const row = sql
      .query<DomainClaim, [number, string, number]>(
        `${claims} AND d.id=? AND d.checked_at=?`,
      )
      .get(now, id, previousCheckedAt)
    if (!row) return false
    // The leaf can expire while waiting for the SQLite writer. A failed
    // renewal invalidates the old binding even if its previous leaf was valid.
    if (status === "active" && expiresAt <= now) status = "renewal-failed"
    if (status === "pending" && row.status !== "pending") status = "suspended"
    const lost =
      row.status === "active" &&
      (status !== "active" ||
        row.expiresAt <= now ||
        row.checkedAt + freshness <= now)
    if (lost) invalidate(row.site)
    // The timestamp doubles as a monotonic compare-and-set version. A delayed
    // DNS response cannot renew a detached, superseded or expired claim.
    const checkedAt = Math.max(now, previousCheckedAt + 1)
    sql.run(
      `UPDATE site_domains SET status=?,checked_at=?,expires_at=?,epoch=?,
      release_at=CASE WHEN ?='active' THEN 0 WHEN release_at=0 THEN ? ELSE release_at END
      WHERE id=?`,
      [status, checkedAt, expiresAt, epoch, status, now + day, id],
    )
    if (row.status !== status || lost)
      record(row.site, `domain-${status}`, row.host)
    return true
  }
  function viewer(
    user: string,
    site: string,
    generation: number,
    viewer: string,
    allow: boolean,
  ) {
    owner(user, site, generation)
    if (!allow) {
      // Deletion by any writer invalidates sessions via site_viewer_revoked.
      if (
        !sql.run("DELETE FROM site_viewers WHERE site=? AND viewer=?", [
          site,
          viewer,
        ]).changes
      )
        throw unavailable()
      return
    }
    if (
      viewer === user ||
      sql
        .query("SELECT 1 FROM site_viewers WHERE site=? LIMIT 1 OFFSET 31")
        .get(site) ||
      !sql.run(
        `INSERT OR IGNORE INTO site_viewers(site,viewer)
        SELECT ?,id FROM users WHERE id=? AND disabled=0 AND must_change_password=0`,
        [site, viewer],
      ).changes
    )
      throw unavailable()
    invalidate(site)
    record(site, "viewer-add")
  }
  return {
    claim: sql.transaction(claim).immediate,
    detach: sql.transaction(detach).immediate,
    checked: sql.transaction(checked).immediate,
    viewer: sql.transaction(viewer).immediate,
    domains,
    domain(host: string) {
      return (
        sql
          .query<DomainClaim, [number, string]>(`${claims} AND d.host=?`)
          .get(Date.now(), host) ?? undefined
      )
    },
    route(host: string) {
      const now = Date.now()
      return (
        sql
          .query<DomainClaim, [number, string, string, number, number, number]>(
            claims +
              " AND d.host=? AND d.epoch=? AND d.status='active' AND d.checked_at>? AND d.checked_at<=? AND d.expires_at>?",
          )
          .get(now, host, epoch, now - freshness, now + 1000, now) ?? undefined
      )
    },
    viewers(site: string) {
      return sql
        .query<{ viewer: string }, [string]>(
          `SELECT v.viewer ${grants} AND v.site=? ORDER BY v.rowid`,
        )
        .all(site)
        .map((v) => v.viewer)
    },
    shared(userId: string) {
      return sql
        .query<{ site: string }, [string]>(
          `SELECT v.site ${grants} AND v.viewer=? ORDER BY v.rowid`,
        )
        .all(userId)
        .map((v) => v.site)
    },
    allowed(site: string, userId: string) {
      return !!sql
        .query(`SELECT 1 ${grants} AND v.site=? AND v.viewer=?`)
        .get(site, userId)
    },
    audit(site: string) {
      return sql
        .query<Audit, [string]>(
          "SELECT at,event,host FROM site_audit WHERE site=? ORDER BY rowid DESC LIMIT 50",
        )
        .all(site)
    },
  }
}
