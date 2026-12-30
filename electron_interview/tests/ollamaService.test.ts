import { EventEmitter } from 'events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn(), execFile: vi.fn() }))
vi.mock('child_process', () => mocks)
const port = vi.hoisted(() => ({ free: 11435 }))
vi.mock('../src/main/freePort', () => ({ findFreePort: async () => port.free }))

import { OLLAMA_MODEL, OllamaService, type SetupStatus } from '../src/main/llm/OllamaService'

describe('OllamaService process ownership', () => {
  const realFetch = global.fetch
  const kill = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.spawn.mockImplementation(() => Object.assign(new EventEmitter(), { pid: 4321, kill }))
  })
  afterEach(() => {
    global.fetch = realFetch
  })

  /** Ollama answers once `up()` is true; the model is already installed. */
  function fakeOllama(up: () => boolean): void {
    global.fetch = vi.fn(async () => {
      if (!up()) throw new Error('ECONNREFUSED')
      return new Response(JSON.stringify({ models: [{ name: OLLAMA_MODEL }] }))
    }) as never
  }

  it('runs its own Ollama without touching other processes, and stops what it started', async () => {
    fakeOllama(() => mocks.spawn.mock.calls.length > 0)
    const service = new OllamaService()
    await service.start()
    expect(mocks.spawn.mock.calls.map((c) => c[1])).toEqual([['serve']])
    // Without this the model process keeps up to 8 GB of old prompts in RAM.
    expect(mocks.spawn.mock.calls[0][2].env).toMatchObject({ OLLAMA_HOST: '127.0.0.1:11435', LLAMA_ARG_CACHE_RAM: '0' })

    service.stop()
    if (process.platform === 'win32') {
      expect(mocks.spawnSync).toHaveBeenCalledWith('taskkill', ['/pid', '4321', '/t', '/f'], expect.anything())
    } else {
      expect(kill).toHaveBeenCalledWith('SIGTERM')
    }
  })

  it.runIf(process.platform === 'win32')('starts inside a model folder with accents, which llama-server cannot open by its full path', async () => {
    const folder = join(mkdtempSync(join(tmpdir(), 'ollama-')), 'José')
    vi.stubEnv('OLLAMA_MODELS', folder)
    fakeOllama(() => mocks.spawn.mock.calls.length > 0)
    await new OllamaService().start()
    vi.unstubAllEnvs()
    expect(mocks.spawn.mock.calls[0][2]).toMatchObject({ cwd: folder, env: { OLLAMA_MODELS: '.' } })
    rmSync(dirname(folder), { recursive: true })
  })

  it.runIf(process.platform === 'win32')('starts through a plain link when installed in a folder with accents', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ollama-'))
    const exe = join(root, 'José', 'ollama', 'ollama.exe')
    mkdirSync(dirname(exe), { recursive: true })
    writeFileSync(exe, '')
    vi.stubEnv('ProgramData', root)
    vi.stubGlobal('process', Object.assign(Object.create(process), { resourcesPath: join(root, 'José') }))
    for (let start = 0; start < 2; start++) {
      mocks.spawn.mockClear()
      fakeOllama(() => mocks.spawn.mock.calls.length > 0)
      await new OllamaService().start()
      const command = String(mocks.spawn.mock.calls[0][0])
      expect(command).not.toContain('José')
      expect(existsSync(command)).toBe(true)
    }
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true })
  })

  it('moves to a free port when its own is taken', async () => {
    port.free = 50123
    fakeOllama(() => mocks.spawn.mock.calls.length > 0)
    const service = new OllamaService()
    await service.start()
    port.free = 11435
    expect(mocks.spawn.mock.calls[0][2].env.OLLAMA_HOST).toBe('127.0.0.1:50123')
    expect(service.getBaseUrl()).toBe('http://127.0.0.1:50123')
  })

  it.runIf(process.platform === 'win32')('removes the model process a crashed Ollama leaves behind', async () => {
    fakeOllama(() => mocks.spawn.mock.calls.length > 0)
    const service = new OllamaService()
    await service.start()
    mocks.spawn.mock.results[0].value.emit('exit', 1)
    expect(String(mocks.execFile.mock.calls[0][1])).toContain('ParentProcessId=4321')
  })

  it('falls back to a running Ollama when it cannot start its own, and leaves that one alone', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocks.spawn.mockImplementation(() => {
      const proc = Object.assign(new EventEmitter(), { pid: undefined, kill })
      setTimeout(() => proc.emit('error', new Error('ENOENT')), 0)
      return proc
    })
    global.fetch = vi.fn(async (url: unknown) => {
      if (!String(url).includes(':11434')) throw new Error('ECONNREFUSED')
      return new Response(JSON.stringify({ models: [{ name: OLLAMA_MODEL }] }))
    }) as never
    const service = new OllamaService()
    await service.start()
    expect(service.getBaseUrl()).toBe('http://127.0.0.1:11434')
    expect(service.isReady()).toBe(true)
    service.stop()
    expect(mocks.spawnSync).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('uses the running Ollama when only that one has the model', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    global.fetch = vi.fn(async (url: unknown) => {
      const shared = String(url).includes(':11434')
      if (!shared && mocks.spawn.mock.calls.length === 0) throw new Error('ECONNREFUSED')
      return new Response(JSON.stringify({ models: shared ? [{ name: OLLAMA_MODEL }] : [] }))
    }) as never
    const service = new OllamaService()
    await service.start()
    expect(service.getBaseUrl()).toBe('http://127.0.0.1:11434')
    warn.mockRestore()
  })

  it('shows the model download and resumes it after an interruption', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const at = (percent: number): string => `{"status":"pulling","completed":${percent * 22000000},"total":2200000000}\n`
    // Lost connection; then 10% further, where the progress gets saved; then done.
    const endings = ['{"error":"connection lost"}\n', at(60), '{"status":"success"}\n']
    global.fetch = vi.fn(async (url: unknown) =>
      String(url).endsWith('/api/pull')
        ? new Response(new ReadableStream({
            start(c) {
              for (const chunk of [at(50).slice(0, 30), at(50).slice(30), endings.shift()]) c.enqueue(new TextEncoder().encode(chunk))
              c.close()
            }
          }))
        : new Response(JSON.stringify({ models: [] }))
    ) as never
    const shown: SetupStatus[] = []
    const started = new OllamaService(undefined, (s) => shown.push(s)).start()
    await vi.advanceTimersByTimeAsync(16000)
    await started
    expect(shown.some((s) => s?.percent === 50)).toBe(true)
    expect(shown.some((s) => s?.text.includes('Check the internet connection'))).toBe(true)
    expect(endings).toEqual([])
    expect(shown.at(-1)).toBeNull()
    warn.mockRestore()
    vi.useRealTimers()
  })

  it('retries without forcing the GPU when the model does not fit, and stays that way', async () => {
    const sent: { think: boolean; options: { num_gpu?: number } }[] = []
    global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      sent.push(body)
      return body.options.num_gpu ? new Response('out of memory', { status: 500 }) : new Response('{}')
    }) as never
    const service = new OllamaService()
    for (let i = 0; i < 2; i++) {
      const { response, dispose } = await service.generate(OLLAMA_MODEL, 'q')
      dispose()
      expect(response.ok).toBe(true)
    }
    expect(sent.map((b) => b.options.num_gpu)).toEqual([99, undefined, undefined])
    expect(sent.every((b) => b.think === false)).toBe(true)
  })

  it('retries a one-off model crash without giving up the full GPU', async () => {
    const layers: (number | undefined)[] = []
    global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      layers.push(JSON.parse(String(init?.body)).options.num_gpu)
      return layers.length === 1 ? new Response('model runner has unexpectedly stopped', { status: 500 }) : new Response('{}')
    }) as never
    const { response, dispose } = await new OllamaService().generate(OLLAMA_MODEL, 'q')
    dispose()
    expect(response.ok).toBe(true)
    expect(layers).toEqual([99, 99])
  })

  it('starts Ollama again when it quit during the session', async () => {
    global.fetch = vi.fn(async () => {
      if (mocks.spawn.mock.calls.length === 0) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
      return new Response('{}')
    }) as never
    const { response, dispose } = await new OllamaService().generate(OLLAMA_MODEL, 'q')
    dispose()
    expect(response.ok).toBe(true)
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
  })
})
