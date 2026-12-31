import { describe, it, expect, vi } from 'vitest'
import { generateKeyPairSync, sign } from 'crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { fileStore, LicenseService } from '../src/main/license/LicenseService'
import { isKeyFor, parsePcCode, pcCodeFrom, seal, signedText } from '../src/main/license/license'

const DAY = 86400000
const START = Date.UTC(2027, 0, 1)
const owner = generateKeyPairSync('ed25519')
const publicKey = owner.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const keyFor = (pcCode: string): string => sign(null, signedText(pcCode), owner.privateKey).toString('base64url')

function pc(id = 'this-pc') {
  const dir = mkdtempSync(join(tmpdir(), 'license-'))
  const files = ['a', 'b', 'c'].map((name) => join(dir, name, 'state'))
  /** Starts the app at a point in time, like after a restart or a new installation. */
  const open = async (day: number, hardwareId = async () => id): Promise<LicenseService> => {
    const service = new LicenseService(files.map(fileStore), hardwareId, publicKey)
    await service.load(START + day * DAY)
    return service
  }
  return { files, open }
}

describe('trial', () => {
  it('runs for 7 days and then locks', async () => {
    const { open } = pc()
    expect((await open(0)).status()).toMatchObject({ state: 'trial', daysLeft: 7 })
    expect((await open(6.5)).status()).toMatchObject({ state: 'trial', daysLeft: 1 })
    const last = await open(7)
    expect(last.status()).toMatchObject({ state: 'expired', daysLeft: 0 })
    expect(last.locked).toBe(true)
  })

  it('does not start again as long as one copy is left, and restores the others', async () => {
    const { files, open } = pc()
    await open(0)
    await open(8)
    for (const kept of files) {
      for (const file of files) if (file !== kept) rmSync(file)
      expect((await open(9)).locked).toBe(true)
      expect(files.every((file) => existsSync(file))).toBe(true)
    }
  })

  it('gives nothing for setting the clock back', async () => {
    const { open } = pc()
    await open(0)
    await open(5)
    expect((await open(1)).status().daysLeft).toBe(1)
    expect((await open(8)).locked).toBe(true)
  })

  it('still runs out after a first start with the clock years ahead', async () => {
    const { open } = pc()
    await open(3650)
    await open(0)
    expect((await open(7)).locked).toBe(true)
  })

  it('ends when only edited copies are left, and keeps them', async () => {
    const { files, open } = pc()
    await open(0)
    const other = seal({ used: 0, lastSeen: START }, pcCodeFrom('another-pc'))
    files.forEach((file, i) => writeFileSync(file, i ? other : 'x'))
    expect((await open(1)).locked).toBe(true)
    expect(readFileSync(files[1], 'utf-8')).toBe(other)
  })

  it('notices the end in an app that stays open', async () => {
    const service = await pc().open(0)
    await service.refresh(START + 7 * DAY)
    expect(service.locked).toBe(true)
  })

  it('locks without touching the copies when the PC cannot be identified', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { files, open } = pc()
    const service = await open(0, () => Promise.reject(new Error('blocked')))
    expect(service.status().state).toBe('unknown')
    expect(files.some((file) => existsSync(file))).toBe(false)
    error.mockRestore()
  })
})

describe('keys', () => {
  it('unlocks an expired PC for good, also with line breaks from an e-mail', async () => {
    const { files, open } = pc()
    await open(0)
    const service = await open(8)
    const key = keyFor(service.status().pcCode)
    expect(await service.activate(` ${key.slice(0, 40)}\r\n${key.slice(40)} `)).toBeNull()
    rmSync(files[0])
    expect((await open(500)).status().state).toBe('licensed')
  })

  it('refuses a key of another PC, also in a copied record', async () => {
    const { open } = pc()
    const other = keyFor(pcCodeFrom('another-pc'))
    expect(await (await open(0)).activate(other)).toContain('not valid for this PC')
    const { files, open: openCopy } = pc()
    const service = await openCopy(0)
    files.forEach((file) => writeFileSync(file, seal({ used: 8 * DAY, lastSeen: START, key: other }, service.status().pcCode)))
    expect((await openCopy(0)).locked).toBe(true)
  })

  it('is accepted by the app only when the owner made it', () => {
    const code = pcCodeFrom('this-pc')
    expect(isKeyFor(keyFor(code), code)).toBe(false) // signed with the test key pair
    expect(isKeyFor('', code)).toBe(false)
  })

  it('reads a PC code typed in another form and finds mistakes', () => {
    const code = pcCodeFrom('this-pc')
    expect(code).toMatch(/^(\w{4}-){3}\w{4}$/)
    expect(parsePcCode(` ${code.toLowerCase().replace(/-/g, ' ')}`)).toBe(code)
    const wrong = (code[0] === '2' ? '3' : '2') + code.slice(1)
    expect(parsePcCode(wrong)).toBeNull()
    expect(parsePcCode('')).toBeNull()
  })
})
