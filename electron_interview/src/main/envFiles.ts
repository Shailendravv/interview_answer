import { config as dotenvConfig } from 'dotenv'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'

/**
 * Loads every existing .env file in priority order. dotenv never overrides a
 * variable that is already set, so the first file to define a key wins and
 * later files only fill in keys the earlier ones left out. Returns the paths
 * that were loaded (never their contents).
 */
export function loadEnvFiles(paths: string[]): string[] {
  const loaded = paths.filter((path) => existsSync(path))
  for (const path of loaded) dotenvConfig({ path, quiet: true })
  return loaded
}

/** Sets one key in a .env file and keeps every other line. */
export function saveEnvValue(path: string, key: string, value: string): void {
  if (!/^[\w-]+$/.test(value)) throw new Error(`${key} contains characters that a key cannot have`)
  const lines = existsSync(path) ? readFileSync(path, 'utf-8').split(/\r?\n/) : []
  const kept = lines.filter((line) => !new RegExp(`^\\s*(export\\s+)?${key}\\s*=`).test(line))
  while (kept.at(-1) === '') kept.pop()
  // Renamed into place, so a crash or full disk cannot leave half a file.
  writeFileSync(`${path}.tmp`, [...kept, `${key}=${value}`, ''].join('\n'), 'utf-8')
  renameSync(`${path}.tmp`, path)
}
