// The licence rules, without Electron: scripts/make-key.mjs uses them too.
import { createHash, createHmac, createPublicKey, verify } from 'crypto'

const DAY_MS = 86400000
export const TRIAL_MS = 7 * DAY_MS
// Smaller steps back are normal corrections of the PC's clock.
const CLOCK_TOLERANCE_MS = 3600000

/** Checks keys but cannot make them; the private half is only on the owner's PC. */
const PUBLIC_KEY = 'MCowBQYDK2VwAyEAN46nsW9RuSHoI2zIwWS+Nei3tFXWMctnN7D6Zh7a1kQ='

// No I, L, O or U: easy to mix up when read aloud or typed.
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export interface LicenseRecord {
  /** Trial time used up, in ms. */
  used: number
  lastSeen: number
  key?: string
}

function letters(text: string, count: number): string {
  return [...createHash('sha256').update(text).digest().subarray(0, count)].map((byte) => LETTERS[byte % 32]).join('')
}

/** What the user sends to the owner; the last two letters catch typing mistakes. */
export function pcCodeFrom(hardwareId: string): string {
  const body = letters(`pc:${hardwareId.toLowerCase()}`, 14)
  return (body + letters(`check:${body}`, 2)).replace(/(.{4})(?=.)/g, '$1-')
}

/** The code in its standard form, or null when it was mistyped. */
export function parsePcCode(input: string): string | null {
  const text = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  if (text.length !== 16 || letters(`check:${text.slice(0, 14)}`, 2) !== text.slice(14)) return null
  return text.replace(/(.{4})(?=.)/g, '$1-')
}

/** The text the owner's key signs. */
export function signedText(pcCode: string): Buffer {
  return Buffer.from(`interview-assistant:${pcCode}`)
}

export function isKeyFor(key: string, pcCode: string, publicKey = PUBLIC_KEY): boolean {
  const signature = Buffer.from(key.replace(/\s/g, ''), 'base64url')
  if (signature.length !== 64) return false
  return verify(null, signedText(pcCode), createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' }), signature)
}

const checksum = (body: string, pcCode: string): string =>
  createHmac('sha256', `licence-record:${pcCode}`).update(body).digest('base64url')

export function seal(record: LicenseRecord, pcCode: string): string {
  const body = Buffer.from(JSON.stringify(record)).toString('base64url')
  return `${body}.${checksum(body, pcCode)}`
}

/** Null when the text was edited or comes from another PC. */
export function unseal(text: string, pcCode: string): LicenseRecord | null {
  const [body, sum] = text.trim().split('.')
  return sum && sum === checksum(body, pcCode) ? JSON.parse(Buffer.from(body, 'base64url').toString()) : null
}

/**
 * Combines the stored copies (null = missing) and counts the time since the last
 * look. Null when copies exist but none is genuine: then there is no trial left.
 */
export function readCopies(copies: (string | null)[], pcCode: string, now: number, publicKey = PUBLIC_KEY): LicenseRecord | null {
  const found = copies.filter((copy) => copy !== null)
  if (found.length === 0) return { used: 0, lastSeen: now }
  const genuine = found.map((copy) => unseal(copy, pcCode)).filter((record) => record !== null)
  if (genuine.length === 0) return null
  const latest = genuine.reduce((a, b) => (b.used > a.used ? b : a))
  const key = genuine.map((record) => record.key).find((k) => k && isKeyFor(k, pcCode, publicKey))
  return { ...advance(latest, now), key }
}

/** Adds the time since the last look; a clock that was set back costs a day. */
export function advance(record: LicenseRecord, now: number): LicenseRecord {
  const passed = now - record.lastSeen
  return { ...record, used: record.used + (passed < -CLOCK_TOLERANCE_MS ? DAY_MS : Math.max(0, passed)), lastSeen: now }
}

export function daysLeft(record: LicenseRecord): number {
  return Math.max(0, Math.ceil((TRIAL_MS - record.used) / DAY_MS))
}
