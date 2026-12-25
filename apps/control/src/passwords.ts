import {
  createHash,
  randomBytes,
  scrypt,
  scryptSync,
  timingSafeEqual,
} from "node:crypto"
import { RetryableError } from "./http-error"

// Synchronous fixture/CLI helper. Request handlers share the bounded pool below.
export function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex")
  const hash = scryptSync(password, salt, 32).toString("hex")
  return `${salt}:${hash}`
}

// Bound both native scrypt memory and the number of retained request bodies.
// A released slot transfers directly to the oldest waiter.
const waiters: Array<() => void> = []
let active = 0
async function derive(password: string, salt: string) {
  if (active < 4) active++
  else {
    if (waiters.length >= 16)
      throw new RetryableError(503, "Please retry shortly", "password_busy", 1)
    await new Promise<void>((resolve) => waiters.push(resolve))
  }
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 32, (error, result) =>
        error ? reject(error) : resolve(result),
      )
    })
  } finally {
    const next = waiters.shift()
    if (next) next()
    else active--
  }
}

export async function hashPasswordAsync(password: string) {
  const salt = randomBytes(16).toString("hex")
  const hash = await derive(password, salt)
  return `${salt}:${hash.toString("hex")}`
}

export async function verifyPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(":")
  if (!salt || !hash) return false
  const next = await derive(password, salt)
  const prev = Buffer.from(hash, "hex")
  if (next.length !== prev.length) return false
  return timingSafeEqual(next, prev)
}

export function randomToken() {
  return randomBytes(32).toString("hex")
}

export function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex")
}
