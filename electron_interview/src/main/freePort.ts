import { createServer, AddressInfo } from 'net'

/** `preferred` when it can be listened on, otherwise any free port. */
export function findFreePort(host: string, preferred: number): Promise<number> {
  const tryPort = (port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const probe = createServer()
      probe.once('error', reject)
      probe.listen(port, host, () => {
        const free = (probe.address() as AddressInfo).port
        probe.close(() => resolve(free))
      })
    })
  return tryPort(preferred).catch(() => tryPort(0))
}
