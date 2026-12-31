import { execFile } from 'child_process'
import { createHash } from 'crypto'
import { mkdir, readFile, rename, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { promisify } from 'util'
import type { LicenseStatus } from '../../shared/licenseStatus'
import { advance, daysLeft, isKeyFor, LicenseRecord, pcCodeFrom, readCopies, seal, TRIAL_MS } from './license'

const run = promisify(execFile)
const system32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32')

/** One place where a copy of the record is kept. */
export interface LicenseStore {
  /** Null when there is no copy; an unreadable copy is an empty text. */
  read(): Promise<string | null>
  write(text: string): Promise<void>
}

export function fileStore(path: string): LicenseStore {
  return {
    read: () => readFile(path, 'utf-8').catch((err) => (err.code === 'ENOENT' ? null : '')),
    async write(text) {
      await mkdir(dirname(path), { recursive: true })
      // Renamed into place, so a crash cannot leave half a file.
      await writeFile(`${path}.tmp`, text, 'utf-8')
      await rename(`${path}.tmp`, path)
    }
  }
}

function registryStore(key: string): LicenseStore {
  const reg = join(system32, 'reg.exe')
  return {
    read: () =>
      run(reg, ['query', key, '/v', 'State'], { windowsHide: true }).then(
        ({ stdout }) => /REG_SZ\s+(\S+)/.exec(stdout)?.[1] ?? '',
        (err) => (err.code === 1 ? null : '')
      ),
    async write(text) {
      await run(reg, ['add', key, '/v', 'State', '/t', 'REG_SZ', '/d', text, '/f'], { windowsHide: true })
    }
  }
}

/** Three places the uninstaller leaves alone, so installing again starts no new trial. */
export function windowsStores(appName: string, userData: string): LicenseStore[] {
  const hash = createHash('sha256').update(`licence:${appName}`).digest('hex')
  const id = `{${[hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-')}}`
  return [
    fileStore(join(userData, 'license.dat')),
    registryStore(`HKCU\\Software\\${id}`),
    fileStore(join(process.env.ProgramData || 'C:\\ProgramData', id, 'state.dat'))
  ]
}

/** The mainboard's ID and Windows' own. Throws rather than return half: that would be another PC code. */
export async function readHardwareId(): Promise<string> {
  const query =
    "(Get-CimInstance Win32_ComputerSystemProduct).UUID; (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography').MachineGuid"
  const powershell = join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  for (let attempt = 1; ; attempt++) {
    try {
      const { stdout } = await run(powershell, ['-NoProfile', '-Command', query], { timeout: 20000, windowsHide: true })
      const ids = stdout.trim().split(/\s+/)
      if (ids.length !== 2 || ids.some((id) => id.length !== 36)) throw new Error('Windows did not return the IDs of this PC')
      return ids.join('|')
    } catch (err) {
      if (attempt === 3) throw err
    }
  }
}

export class LicenseService {
  private pcCode = ''
  /** Null when the stored copies were edited. */
  private record: LicenseRecord | null = null

  constructor(
    private stores: LicenseStore[],
    private hardwareId: () => Promise<string> = readHardwareId,
    private publicKey?: string
  ) {}

  async load(now = Date.now()): Promise<void> {
    try {
      const [id, ...copies] = await Promise.all([this.hardwareId(), ...this.stores.map((store) => store.read())])
      this.pcCode = pcCodeFrom(id as string)
      this.record = readCopies(copies, this.pcCode, now, this.publicKey)
      if (this.record) await this.save()
    } catch (err) {
      console.error('[license] this PC could not be identified:', err)
    }
    const { state, daysLeft } = this.status()
    console.log(`[license] ${state}, trial days left: ${daysLeft}`)
  }

  status(): LicenseStatus {
    const { pcCode, record } = this
    if (!pcCode) return { state: 'unknown', pcCode, daysLeft: 0 }
    if (record?.key) return { state: 'licensed', pcCode, daysLeft: 0 }
    const days = record ? daysLeft(record) : 0
    return { state: days > 0 ? 'trial' : 'expired', pcCode, daysLeft: days }
  }

  get locked(): boolean {
    const { state } = this.status()
    return state === 'expired' || state === 'unknown'
  }

  /** Counts the time since the last look, for an app that stays open for days. */
  async refresh(now = Date.now()): Promise<void> {
    if (!this.record) return
    this.record = advance(this.record, now)
    await this.save()
  }

  /** Null when the key was accepted, otherwise the message for the user. */
  async activate(input: string): Promise<string | null> {
    const key = input.replace(/\s/g, '')
    if (!this.pcCode) return 'This PC could not be identified. Restart the app and try again.'
    if (!isKeyFor(key, this.pcCode, this.publicKey)) return 'This key is not valid for this PC. Copy the whole key again, or check that it was made for the PC code above.'
    const previous = this.record
    this.record = { ...(previous ?? { used: TRIAL_MS, lastSeen: Date.now() }), key }
    if (await this.save()) return null
    this.record = previous
    return 'The key is correct but could not be saved. Check that the disk is not full and try again.'
  }

  /** False when no copy could be written. */
  private async save(): Promise<boolean> {
    const text = seal(this.record!, this.pcCode)
    const results = await Promise.allSettled(this.stores.map((store) => store.write(text)))
    for (const result of results) if (result.status === 'rejected') console.warn('[license] one copy not saved:', result.reason?.code ?? 'error')
    return results.some((result) => result.status === 'fulfilled')
  }
}
