import { EventEmitter } from 'events'
import { createServer, AddressInfo } from 'net'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { WhisperServerProvider, pickVulkanDevice } from '../src/main/stt/WhisperServerProvider'

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  fetch: vi.fn()
}))

vi.mock('child_process', () => ({
  spawn: mocks.spawn
}))

class FakeStdout extends EventEmitter {}

class FakeProcess extends EventEmitter {
  stdout = new FakeStdout()
  stderr = new FakeStdout()
  killed = false
  kill(): void {
    this.killed = true
  }
}

function makeProvider(): WhisperServerProvider {
  return new WhisperServerProvider({
    modelPath: '/models/ggml-small.en.bin',
    binaryPath: 'whisper-server',
    host: '127.0.0.1',
    port: 8080
  })
}

const bytes = (n: number): Buffer => Buffer.alloc(n, 0x01)

const okJson = (data: unknown) => ({ ok: true, json: async () => data })

describe('WhisperServerProvider', () => {
  beforeEach(() => {
    mocks.spawn.mockReset()
    mocks.spawn.mockImplementation(() => new FakeProcess())
    mocks.fetch.mockReset()
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes('/health')) {
        // Health only reports ok once whisper-server has actually been spawned,
        // so the first start() goes through the spawn path and later starts reuse it.
        if (mocks.spawn.mock.calls.length > 0) return okJson({ status: 'ok' })
        return { ok: false, status: 503, json: async () => ({}) }
      }
      return okJson({
        text: 'Node.js is a runtime',
        segments: [{ text: 'Node.js is a runtime', no_speech_prob: 0.02 }]
      })
    })
    global.fetch = mocks.fetch
  })

  it('runs in the model folder, because whisper.cpp crashes on a path with accents', async () => {
    await makeProvider().start()
    const [, args, options] = mocks.spawn.mock.calls[0]
    expect(args.slice(0, 2)).toEqual(['-m', 'ggml-small.en.bin'])
    expect(options.cwd).toBe('/models')
  })

  it('emits interim transcripts (isFinal=false) at the byte threshold', async () => {
    const provider = makeProvider()
    const events: { text: string; isFinal: boolean }[] = []
    provider.on('transcript', (text, isFinal) => events.push({ text, isFinal }))
    await provider.start()

    provider.feedAudioChunk(bytes(16000))

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toEqual({ text: 'Node.js is a runtime', isFinal: false })
  })

  it('finalize() transcribes buffered audio as final', async () => {
    const provider = makeProvider()
    const events: { text: string; isFinal: boolean }[] = []
    provider.on('transcript', (text, isFinal) => events.push({ text, isFinal }))
    await provider.start()

    provider.feedAudioChunk(bytes(8000))
    provider.finalize()

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toEqual({ text: 'Node.js is a runtime', isFinal: true })
  })

  it('finalize() while a transcribe is in flight makes the in-flight result final', async () => {
    const provider = makeProvider()
    const events: { text: string; isFinal: boolean }[] = []
    provider.on('transcript', (text, isFinal) => events.push({ text, isFinal }))
    await provider.start()

    provider.feedAudioChunk(bytes(16000))
    provider.finalize()

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toEqual({ text: 'Node.js is a runtime', isFinal: true })
  })

  it('ignores audio chunks before start()', async () => {
    const provider = makeProvider()

    provider.feedAudioChunk(bytes(16000))

    expect(mocks.spawn).toHaveBeenCalledTimes(0)
    expect(mocks.fetch).toHaveBeenCalledTimes(0)
  })

  it('start() spawns only once and is idempotent while healthy', async () => {
    const provider = makeProvider()

    await provider.start()
    expect(mocks.spawn).toHaveBeenCalledTimes(1)

    await provider.start()
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
  })

  it('never adopts a server it did not start', async () => {
    // Something else already answers /health on the configured port.
    const other = createServer()
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
    const taken = (other.address() as AddressInfo).port
    mocks.fetch.mockImplementation(async () => okJson({ status: 'ok' }))
    try {
      const provider = new WhisperServerProvider({
        modelPath: '/models/ggml-small.en.bin',
        binaryPath: 'whisper-server',
        port: taken
      })
      await provider.start()
      expect(mocks.spawn).toHaveBeenCalledTimes(1)
      const args = mocks.spawn.mock.calls[0][1] as string[]
      const used = args[args.indexOf('--port') + 1]
      expect(used).not.toBe(String(taken))
      expect(String(mocks.fetch.mock.calls.at(-1)![0])).toBe(`http://127.0.0.1:${used}/health`)
    } finally {
      other.close()
    }
  })

  it('stop() then start() spawns a new server and transcribes with it', async () => {
    const provider = makeProvider()
    const events: { text: string; isFinal: boolean }[] = []
    provider.on('transcript', (text, isFinal) => events.push({ text, isFinal }))
    await provider.start()
    expect(mocks.spawn).toHaveBeenCalledTimes(1)

    provider.stop()
    await provider.start()

    expect(mocks.spawn).toHaveBeenCalledTimes(2)

    provider.feedAudioChunk(bytes(16000))
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toEqual({ text: 'Node.js is a runtime', isFinal: false })
  })

  it('kills a hung server and transcribes the same audio again', async () => {
    const provider = new WhisperServerProvider({
      modelPath: '/models/ggml-small.en.bin',
      binaryPath: 'whisper-server',
      host: '127.0.0.1',
      port: 8080,
      inferenceTimeoutMs: 50
    })
    const events: { text: string; isFinal: boolean }[] = []
    const errors: Error[] = []
    provider.on('transcript', (text, isFinal) => events.push({ text, isFinal }))
    provider.on('error', (err) => errors.push(err))
    await provider.start()

    let inferenceCalls = 0
    mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/health')) return okJson({ status: 'ok' })
      if (url.includes('/inference')) {
        inferenceCalls++
        if (inferenceCalls === 1) {
          // First inference never returns; only settles when the timeout aborts it.
          await new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('timed out', 'TimeoutError'))
            )
          })
        }
      }
      return okJson({
        text: 'recovered',
        segments: [{ text: 'recovered', no_speech_prob: 0.01 }]
      })
    })

    const hung = mocks.spawn.mock.results[0].value as FakeProcess
    hung.kill = () => {
      hung.killed = true
      setTimeout(() => hung.emit('exit', null), 0)
    }
    provider.feedAudioChunk(bytes(16000))

    // The question is late, not lost, and does not surface as an engine error.
    await vi.waitFor(() => expect(events).toEqual([{ text: 'recovered', isFinal: false }]))
    expect(hung.killed).toBe(true)
    expect(mocks.spawn).toHaveBeenCalledTimes(2)
    expect(errors).toHaveLength(0)
    events.length = 0

    // Pipeline is unblocked: a new segment transcribes normally and finalizes.
    provider.feedAudioChunk(bytes(16000))
    provider.finalize()
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toEqual({ text: 'recovered', isFinal: true })
  })

  it('keeps respawning after crashes spread over a long session', async () => {
    const provider = makeProvider()
    await provider.start()
    for (let crash = 1; crash <= 6; crash++) {
      const proc = mocks.spawn.mock.results.at(-1)!.value as FakeProcess
      proc.emit('exit', 1)
      await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(crash + 1))
      await provider.start() // waits for the respawn instead of adding a server
    }
    expect(mocks.spawn).toHaveBeenCalledTimes(7)
  })

  it('appends the prompt form field when initialPrompt is configured', async () => {
    const provider = new WhisperServerProvider({
      modelPath: '/models/ggml-small.en.bin',
      binaryPath: 'whisper-server',
      host: '127.0.0.1',
      port: 8080,
      initialPrompt: 'Interview Q&A. Keywords: Node.js'
    })
    provider.on('transcript', () => {})
    await provider.start()

    let promptValue: string | null = null
    mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/health')) return okJson({ status: 'ok' })
      if (url.includes('/inference')) {
        const form = init?.body as FormData
        promptValue = form.get('prompt') as string | null
        return okJson({
          text: 'x',
          segments: [{ text: 'x', no_speech_prob: 0.01 }]
        })
      }
      return okJson({})
    })

    provider.feedAudioChunk(bytes(16000))
    await vi.waitFor(() => expect(promptValue).not.toBeNull())
    expect(promptValue).toBe('Interview Q&A. Keywords: Node.js')
  })

  it('cancel() aborts an in-flight inference, clears the deadlock, and recovers', async () => {
    const provider = makeProvider()
    const errors: Error[] = []
    provider.on('error', (err) => errors.push(err))
    await provider.start()

    let inferenceAborted = false
    let inferenceCalls = 0
    mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/health')) return okJson({ status: 'ok' })
      if (url.includes('/inference')) {
        inferenceCalls++
        if (inferenceCalls === 1) {
          // Only the first request hangs until explicitly aborted (the deadlock case).
          await new Promise<void>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              inferenceAborted = true
              reject(new DOMException('aborted', 'AbortError'))
            })
          })
        }
      }
      return okJson({
        text: 'x',
        segments: [{ text: 'x', no_speech_prob: 0.01 }]
      })
    })

    provider.feedAudioChunk(bytes(16000))
    await vi.waitFor(() => {
      const inferenceCalls = mocks.fetch.mock.calls.filter((c) => String(c[0]).includes('/inference'))
      expect(inferenceCalls.length).toBe(1)
    })

    provider.cancel()

    await new Promise((r) => setTimeout(r, 50))
    expect(inferenceAborted).toBe(true)
    expect(errors).toHaveLength(0)

    // Pipeline is unblocked: a new segment transcribes and finalizes normally.
    const events: { text: string; isFinal: boolean }[] = []
    provider.on('transcript', (text, isFinal) => events.push({ text, isFinal }))
    provider.feedAudioChunk(bytes(16000))
    provider.finalize()

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toEqual({ text: 'x', isFinal: true })
  })

  it('caps the POST body size and drains the remainder', async () => {
    const provider = makeProvider()
    const sizes: number[] = []
    provider.on('transcript', () => {})
    await provider.start()

    mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/health')) return okJson({ status: 'ok' })
      if (url.includes('/inference')) {
        const form = init?.body as FormData
        const blob = form.get('file') as Blob
        sizes.push(blob.size - 44)
        return okJson({
          text: 'x',
          segments: [{ text: 'x', no_speech_prob: 0.01 }]
        })
      }
      return okJson({})
    })

    provider.feedAudioChunk(bytes(300 * 1024))
    provider.finalize()

    await vi.waitFor(() => expect(sizes.length).toBe(2))
    expect(sizes.every((s) => s <= 256 * 1024)).toBe(true)
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(300 * 1024)
  })

  describe('no-speech filtering (OpenAI joint semantics)', () => {
    function makeSegmentProvider(
      segments: { text: string; no_speech_prob?: number; avg_logprob?: number }[]
    ): { provider: WhisperServerProvider; events: { text: string; isFinal: boolean }[] } {
      const provider = makeProvider()
      const events: { text: string; isFinal: boolean }[] = []
      provider.on('transcript', (text, isFinal) => events.push({ text, isFinal }))
      void provider.start().then(() => {
        // start() installs default fetch; override after health resolves.
        mocks.fetch.mockImplementation(async (url: string) => {
          if (url.includes('/health')) return okJson({ status: 'ok' })
          return okJson({ text: segments.map((s) => s.text).join(' '), segments })
        })
      })
      return { provider, events }
    }

    it('keeps uncertain-but-confident speech (high nsp, good logprob)', async () => {
      const { provider, events } = makeSegmentProvider([
        { text: 'To understand with Gen AI.', no_speech_prob: 0.841, avg_logprob: -0.42 }
      ])
      await provider.start()
      provider.feedAudioChunk(bytes(16000))
      await vi.waitFor(() => expect(events).toHaveLength(1))
      expect(events[0].text).toBe('To understand with Gen AI.')
    })

    it('still drops true non-speech (high nsp AND poor logprob)', async () => {
      const { provider, events } = makeSegmentProvider([
        { text: '…', no_speech_prob: 0.93, avg_logprob: -1.7 },
        { text: 'real words', no_speech_prob: 0.05, avg_logprob: -0.5 }
      ])
      await provider.start()
      provider.feedAudioChunk(bytes(16000))
      await vi.waitFor(() => expect(events).toHaveLength(1))
      expect(events[0].text).toBe('real words')
    })
  })

  describe('start-up self-test (GPU builds)', () => {
    const gpuProvider = (): WhisperServerProvider =>
      new WhisperServerProvider({
        name: 'whisper-server-vulkan',
        modelPath: '/models/ggml-small.en.bin',
        binaryPath: 'whisper-server',
        selfTest: true
      })

    it('transcribes a second of silence before reporting ready', async () => {
      const provider = gpuProvider()
      await provider.start()
      const inference = mocks.fetch.mock.calls.filter((c) => String(c[0]).includes('/inference'))
      expect(inference).toHaveLength(1)
    })

    it('warms the GPU without emitting a transcript, and leaves CPU builds alone', async () => {
      const posts = (): number => mocks.fetch.mock.calls.filter(([url]) => String(url).includes('/inference')).length
      const cpu = makeProvider()
      await cpu.start()
      await cpu.warmUp()
      expect(posts()).toBe(0)
      cpu.stop()

      const gpu = new WhisperServerProvider({ modelPath: '/m.bin', binaryPath: 'whisper-server', selfTest: true })
      const transcripts: string[] = []
      gpu.on('transcript', (text) => transcripts.push(text))
      await gpu.start()
      const before = posts()
      await Promise.all([gpu.warmUp(), gpu.warmUp()])
      expect(posts()).toBe(before + 1)

      gpu.feedAudioChunk(bytes(16000)) // a real request is now in flight
      await gpu.warmUp()
      expect(posts()).toBe(before + 2)
      await vi.waitFor(() => expect(transcripts).toHaveLength(1))
      gpu.stop()
    })

    it('drops a running warm-up when a real question arrives', async () => {
      const provider = gpuProvider()
      await provider.start()
      const base = mocks.fetch.getMockImplementation()!
      let dropped = false
      mocks.fetch.mockImplementation((url: string, init?: RequestInit) => {
        if (!url.includes('?silence')) return base(url, init)
        return new Promise((_, reject) =>
          init!.signal!.addEventListener('abort', () => {
            dropped = true
            reject(new Error('aborted'))
          })
        )
      })
      const warming = provider.warmUp()
      provider.feedAudioChunk(bytes(16000))
      await warming
      expect(dropped).toBe(true)
      provider.stop()
    })

    it('rejects start() and kills the server when the self-test fails', async () => {
      const proc = new FakeProcess()
      mocks.spawn.mockImplementation(() => proc)
      const base = mocks.fetch.getMockImplementation()!
      mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes('/inference')) return { ok: false, status: 500, json: async () => ({}) }
        return base(url, init)
      })
      const provider = gpuProvider()
      await expect(provider.start()).rejects.toThrow('whisper-server-vulkan self-test failed: HTTP 500')
      expect(proc.killed).toBe(true)
    })

    it('rejects start() on a DLL-load failure even when an error listener is attached', async () => {
      // A restart: FallbackSTTEngine's forwarding listener already exists, which
      // used to swallow the failure and keep a dead engine as current.
      const proc = new FakeProcess()
      mocks.spawn.mockImplementation(() => {
        setTimeout(() => proc.emit('exit', 0xc0000135), 0)
        return proc
      })
      mocks.fetch.mockImplementation(async () => ({ ok: false, status: 503, json: async () => ({}) }))
      const provider = gpuProvider()
      provider.on('error', () => {})
      await expect(provider.start()).rejects.toThrow('cannot load a required DLL')
    })
  })
})

describe('transcript logging', () => {
  it.each([['', false], ['1', true]])('STT_DEBUG="%s" logs spoken text: %s', async (debug, expected) => {
    vi.stubEnv('STT_DEBUG', debug)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    global.fetch = vi.fn(async (url: string) =>
      url.includes('/health')
        ? okJson({ status: 'ok' })
        : okJson({
            segments: [
              { text: 'kept words' },
              { text: 'dropped words', no_speech_prob: 0.99, avg_logprob: -2 }
            ]
          })
    ) as never
    const provider = makeProvider()
    try {
      await provider.start()
      const done = new Promise((resolve) => provider.on('transcript', resolve))
      provider.feedAudioChunk(bytes(16000))
      await done
      const logged = JSON.stringify(log.mock.calls)
      expect(logged).toContain('1 kept')
      expect(logged.includes('kept words')).toBe(expected)
      expect(logged.includes('dropped words')).toBe(expected)
    } finally {
      provider.stop()
      log.mockRestore()
      vi.unstubAllEnvs()
    }
  })
})

describe('Vulkan build without a graphics driver', () => {
  it('fails to start, so that the CPU engine takes over', async () => {
    mocks.spawn.mockReset()
    mocks.spawn.mockImplementation(() => {
      const probe = new FakeProcess()
      setTimeout(() => {
        probe.stderr.emit('data', Buffer.from('error: failed to initialize whisper context'))
        probe.emit('exit', 3)
      }, 0)
      return probe
    })
    const provider = new WhisperServerProvider({ modelPath: '/models/m.bin', binaryPath: 'whisper-server', selfTest: true, preferDiscreteGpu: true })
    await expect(provider.start()).rejects.toThrow('no graphics card')
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
  })
})

describe('pickVulkanDevice', () => {
  const hybrid = [
    'ggml_vulkan: Found 2 Vulkan devices:',
    'ggml_vulkan: 0 = Intel(R) Iris(R) Xe Graphics (Intel Corporation) | uma: 1 | fp16: 1 | bf16: 0 | warp size: 32',
    'ggml_vulkan: 1 = NVIDIA GeForce RTX 3050 Laptop GPU (NVIDIA) | uma: 0 | fp16: 1 | bf16: 1 | warp size: 32',
    "whisper_init_from_file_with_params_no_state: failed to open 'x.bin'"
  ].join('\n')

  it('picks the discrete GPU on a hybrid laptop (integrated listed first)', () => {
    expect(pickVulkanDevice(hybrid)).toBe(1)
  })

  it('keeps the default device when there is only an integrated GPU or no listing', () => {
    expect(pickVulkanDevice('ggml_vulkan: 0 = Intel(R) UHD Graphics (Intel Corporation) | uma: 1 | fp16: 1')).toBeUndefined()
    expect(pickVulkanDevice('ggml_vulkan: No devices found.')).toBeUndefined()
  })
})
