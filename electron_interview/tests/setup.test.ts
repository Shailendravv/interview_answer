import { EventEmitter } from 'events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runSetup, SETUP_FAILED, SETUP_OK, SETUP_SLOW } from '../src/main/setup'
import type { SetupStatus } from '../src/main/llm/OllamaService'

function run(opts: { engine?: string; answer?: string; gpuShare?: number; start?: (onSetup: (s: SetupStatus) => void) => Promise<void> }) {
  const stt = Object.assign(new EventEmitter(), {
    name: 'test',
    start: async () => void stt.emit('status', { engine: opts.engine ?? 'whisper-server-vulkan', error: null }),
    stop: vi.fn()
  })
  const stop = vi.fn()
  const lines: { text: string; percent?: number }[] = []
  const code = runSetup({
    stt: stt as never,
    createOllama: (onSetup) =>
      ({
        start: () => (opts.start ? opts.start(onSetup) : Promise.resolve()),
        chat: async () => ({ response: new Response(JSON.stringify({ message: { content: opts.answer ?? 'A runtime.' } })), dispose: () => {} }),
        gpuShare: async () => opts.gpuShare ?? 1,
        stop
      }) as never,
    report: (text, percent) => lines.push({ text, percent })
  })
  return { code, lines, stop, sttStop: stt.stop }
}

describe('installer setup mode', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('passes when speech and answers run on the GPU, and stops both', async () => {
    const setup = run({ start: async (onSetup) => { onSetup({ text: 'Downloading', percent: 40 }); onSetup(null) } })
    expect(await setup.code).toBe(SETUP_OK)
    expect(setup.lines).toContainEqual({ text: 'Downloading: 40%', percent: 40 })
    expect(setup.stop).toHaveBeenCalled()
    expect(setup.sttStop).toHaveBeenCalled()
  })

  it.each([{ gpuShare: 0 }, { engine: 'whisper-server' }])('says so when the graphics card is not used: %o', async (opts) => {
    const setup = run(opts)
    expect(await setup.code).toBe(SETUP_SLOW)
    expect(setup.lines.at(-1)?.text).toContain('graphics driver')
  })

  it.each([{ answer: ' ' }, { engine: 'none' }])('fails without an answer or speech: %o', async (opts) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await run(opts).code).toBe(SETUP_FAILED)
  })

  it('gives up when the download makes no progress, although retries keep reporting', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const setup = run({ start: (onSetup) => new Promise(() => { setInterval(() => onSetup({ text: 'Check the internet connection' }), 15000) }) })
    await vi.advanceTimersByTimeAsync(200000)
    expect(await setup.code).toBe(SETUP_FAILED)
    expect(setup.lines.at(-1)?.text).toContain('continues the download')
    expect(setup.stop).toHaveBeenCalled()
  })
})
