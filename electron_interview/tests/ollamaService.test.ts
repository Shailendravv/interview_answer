import { EventEmitter } from 'events'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn() }))
vi.mock('child_process', () => mocks)

import { OllamaService } from '../src/main/llm/OllamaService'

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
      return new Response(JSON.stringify({ models: [{ name: 'qwen2.5-coder:1.5b' }] }))
    }) as never
  }

  it('starts Ollama without touching other processes, and stops what it started', async () => {
    fakeOllama(() => mocks.spawn.mock.calls.length > 0)
    const service = new OllamaService()
    await service.start()
    expect(mocks.spawn.mock.calls.map((c) => c[1])).toEqual([['serve']])

    service.stop()
    if (process.platform === 'win32') {
      expect(mocks.spawnSync).toHaveBeenCalledWith('taskkill', ['/pid', '4321', '/t', '/f'], expect.anything())
    } else {
      expect(kill).toHaveBeenCalledWith('SIGTERM')
    }
  })

  it('leaves an Ollama that was already running alone', async () => {
    fakeOllama(() => true)
    const service = new OllamaService()
    await service.start()
    service.stop()
    expect(mocks.spawn).not.toHaveBeenCalled()
    expect(mocks.spawnSync).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })
})
