/**
 * Interview text may only reach the log files when STT_DEBUG is on. Read at
 * call time: modules are imported before the .env files are loaded.
 */
export function sttDebugEnabled(): boolean {
  return process.env.STT_DEBUG === '1' || process.env.STT_DEBUG === 'true'
}
