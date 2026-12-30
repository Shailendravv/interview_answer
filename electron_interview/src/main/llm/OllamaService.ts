import { execFile, spawn, spawnSync, ChildProcess } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, symlinkSync, unlinkSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import { createIdleAbortSignal } from './idleSignal'
import { findFreePort } from '../freePort'

/** The local model for answers, summaries and the optional LLM router. */
export const OLLAMA_MODEL = 'granite4.2:3b'

/**
 * Context window every request to a generation model uses. Ollama 0.30
 * defaults to 32768, which overfills a 4 GB GPU with granite4.2:3b; 8192 needs
 * 2.84 GB (measured) and leaves room for the longest prompt ContextService
 * builds. Every request to the same model must use the same value -- a
 * different num_ctx forces a reload.
 */
export const OLLAMA_NUM_CTX = Number(process.env.OLLAMA_NUM_CTX) || 8192

// "Every layer". Ollama's own estimate leaves part of granite4.2:3b on the CPU
// of a 4 GB GPU: 22 tokens/s instead of 60 (measured), though it fits.
const ALL_GPU_LAYERS = 99

// The app runs its own Ollama next to the user's, because only the server's
// environment can turn off llama-server's copy of old prompts in RAM. That
// copy grew ~125 MB per question up to 8 GB: after 15 minutes of back-to-back
// questions a 16 GB PC had 0.3 GB left. Model files are shared.
const OWN_PORT = 11435
const SHARED_URL = 'http://127.0.0.1:11434'

/**
 * Wait for the first response bytes. A question asked right after launch waits
 * for the model load (11 s measured), or for a failed GPU load (15 s) + retry.
 */
export const OLLAMA_CONNECT_MS = 60000

// Once the model has answered it stays loaded; only a reload after a crash
// (6 s measured) is this slow. Longer means Ollama hangs, and every following
// question waits behind this one.
const OLLAMA_LOADED_CONNECT_MS = 20000

// The first start on a new PC waits for the virus scanner.
const SERVER_START_MS = 60000

const PULL_RETRY_MS = 15000
// Ollama saves how far a download got only when the request ends. Closing the
// app kills it, which lost everything so far, so the request is renewed this often.
const PULL_SAVE_PERCENT = 10
const PULL_SAVE_PAUSE_MS = 1000

// Silence allowed while downloading a model; checking a 2 GB file is silent too.
const PULL_STALL_MS = 300000

export interface OllamaGenerationOptions {
  /** Max tokens to generate. Without it Ollama runs until the context fills. */
  num_predict?: number
  temperature?: number
}

/**
 * A streaming response plus its stall watchdog. The watchdog must stay armed
 * while the body is read -- the caller calls progress() per chunk and
 * dispose() when done -- or a stalled stream would hang forever.
 */
export interface OllamaStream {
  response: Response
  progress: () => void
  dispose: () => void
}


/** First-start progress for the window; null once answers can be generated. */
export type SetupStatus = { text: string; percent?: number } | null

/** The Windows installer brings its own Ollama; elsewhere the installed one is used. */
function ollamaCommand(): string {
  if (process.platform !== 'win32') return 'ollama'
  const bundled = join(process.resourcesPath ?? '', 'ollama', 'ollama.exe')
  if (!existsSync(bundled)) return 'ollama.exe'
  return isAscii(bundled) ? bundled : asciiLinkTo(bundled)
}

const isAscii = (path: string): boolean => /^[\x20-\x7e]*$/.test(path)

/**
 * Ollama does not find its GPU library below a folder with letters outside
 * ASCII and answers on the CPU, so it is started through a plainly named link.
 */
function asciiLinkTo(exe: string): string {
  const folder = dirname(exe)
  const id = createHash('sha256').update(folder).digest('hex').slice(0, 8)
  const link = join(process.env.ProgramData || 'C:\\ProgramData', `interview-assistant-ollama-${id}`)
  try {
    unlinkSync(link)
  } catch { /* first start */ }
  try {
    symlinkSync(folder, link, 'junction')
    return join(link, 'ollama.exe')
  } catch (err) {
    console.warn('[ollama] no link to its folder; answers may run on the CPU:', err)
    return exe
  }
}

/**
 * llama-server on Windows cannot open a model below a folder with letters
 * outside ASCII, such as "C:\Users\José". Started inside the model folder,
 * Ollama hands it a relative path instead.
 */
function modelFolderOptions(): { cwd?: string; env?: { OLLAMA_MODELS: string } } {
  const folder = process.env.OLLAMA_MODELS || join(homedir(), '.ollama', 'models')
  if (process.platform !== 'win32' || isAscii(folder)) return {}
  mkdirSync(folder, { recursive: true })
  return { cwd: folder, env: { OLLAMA_MODELS: '.' } }
}

export interface OllamaModel {
  name: string
  loaded: boolean
}

function stripUndefined(options?: OllamaGenerationOptions): OllamaGenerationOptions {
  const out: OllamaGenerationOptions = {}
  if (options?.num_predict !== undefined) out.num_predict = options.num_predict
  if (options?.temperature !== undefined) out.temperature = options.temperature
  return out
}

export class OllamaService {
  private process: ChildProcess | null = null
  private ownUrl = `http://127.0.0.1:${OWN_PORT}`
  private baseUrl = this.ownUrl
  private ready = false
  private models: Map<string, boolean> = new Map()
  private forceGpu = true
  private lastPercent = -1
  /** stop() was called: the app is closing. */
  private stopped = false
  private orphansKilled: Promise<void> = Promise.resolve()

  constructor(private modelNames: string[] = [OLLAMA_MODEL], private onSetup: (status: SetupStatus) => void = () => {}) {}

  async start(): Promise<void> {
    try {
      await this.startServer()
    } catch (err) {
      this.onSetup({ text: `The answer engine could not start: ${err instanceof Error ? err.message : String(err)}` })
      throw err
    }

    for (const model of this.modelNames) {
      await this.ensureModel(model)
    }
    this.onSetup(null)

    this.preloadModels()
  }

  private async startServer(): Promise<void> {
    try {
      // Already up only if an earlier run of the app was killed.
      if (!(await this.isOllamaRunning())) {
        this.ownUrl = this.baseUrl = `http://127.0.0.1:${await findFreePort('127.0.0.1', OWN_PORT)}`
        await this.spawnOllama()
      }
      if (await this.onlySharedHasModels()) throw new Error('its models are in another folder')
    } catch (err) {
      if (!(await this.isOllamaRunning(SHARED_URL))) throw err
      console.warn('[ollama] using the Ollama that is already running:', err)
      this.stop()
      this.stopped = false
      this.baseUrl = SHARED_URL
    }
    this.ready = true
    if (this.baseUrl === this.ownUrl) await this.unloadShared()
  }

  private async isOllamaRunning(url = this.baseUrl): Promise<boolean> {
    return (await this.listModels(url, 'tags')) !== null
  }

  /** Installed ('tags') or loaded ('ps') models; null when nothing answers. */
  private async listModels(url: string, kind: 'tags' | 'ps'): Promise<string[] | null> {
    try {
      const res = await fetch(`${url}/api/${kind}`, { signal: AbortSignal.timeout(2000) })
      if (!res.ok) return null
      return ((await res.json()) as { models?: { name: string }[] }).models?.map((m) => m.name) ?? []
    } catch {
      return null
    }
  }

  /** A model folder chosen in Ollama's own settings is unknown to our server. */
  private async onlySharedHasModels(): Promise<boolean> {
    const own = (await this.listModels(this.ownUrl, 'tags')) ?? []
    if (this.modelNames.every((m) => own.includes(m))) return false
    const shared = (await this.listModels(SHARED_URL, 'tags')) ?? []
    return this.modelNames.every((m) => shared.includes(m))
  }

  /** The user's Ollama may hold our model in GPU memory; it does not fit twice. */
  private async unloadShared(): Promise<void> {
    for (const model of (await this.listModels(SHARED_URL, 'ps')) ?? []) {
      if (!this.modelNames.includes(model)) continue
      await fetch(`${SHARED_URL}/api/generate`, {
        method: 'POST',
        body: JSON.stringify({ model, keep_alive: 0 }),
        signal: AbortSignal.timeout(5000)
      }).catch(() => {})
    }
  }

  private spawnOllama(): Promise<void> {
    return new Promise((resolve, reject) => {
      const { cwd, env } = modelFolderOptions()
      const proc = spawn(ollamaCommand(), ['serve'], {
        cwd,
        stdio: 'ignore', // an unread pipe blocks Ollama once it is full
        windowsHide: true,
        env: {
          ...process.env,
          OLLAMA_HOST: new URL(this.baseUrl).host,
          OLLAMA_NOPRUNE: '1', // never delete model files the user's Ollama is downloading
          LLAMA_ARG_CACHE_RAM: '0',
          ...env
        }
      })

      this.process = proc

      let settled = false
      const succeed = (): void => {
        if (settled) return
        settled = true
        this.ready = true
        resolve()
      }
      const fail = (message: string): void => {
        if (settled) return
        settled = true
        this.ready = false
        reject(new Error(message))
      }

      proc.on('error', (err) => {
        fail(`Failed to start Ollama: ${err.message}`)
      })

      proc.on('exit', (code) => {
        if (this.process === proc) {
          this.ready = false
          this.process = null
          this.orphansKilled = this.killOrphans(proc.pid)
        }
        if (code !== 0) {
          fail(`Ollama exited with code ${code}`)
        }
      })

      // Poll the server until it actually accepts requests. A blind timer would
      // let the app think Ollama is "ready" while it is still starting (or never
      // started), turning every first question into a connection error.
      const startedAt = Date.now()
      const poll = async (): Promise<void> => {
        try {
          const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(1500) })
          if (res.ok) {
            succeed()
            return
          }
        } catch { /* not up yet */ }
        if (settled) return
        if (Date.now() - startedAt > SERVER_START_MS) {
          fail(`Ollama did not become reachable at ${this.baseUrl} within ${SERVER_START_MS / 1000}s after starting`)
          return
        }
        setTimeout(() => { void poll() }, 500)
      }
      void poll()
    })
  }

  private async ensureModel(model: string): Promise<void> {
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`)
      const data = (await res.json()) as { models?: { name: string }[] }
      const exists = data.models?.some((m) => m.name === model || m.name.startsWith(model))

      if (!exists) {
        console.log(`Pulling model ${model}...`)
        this.onSetup({ text: 'Downloading the answer model (only once)' })
        await this.pullUntilDone(model)
      }

      this.models.set(model, false)
    } catch (err) {
      console.error(`Failed to ensure model ${model}:`, err)
    }
  }

  /** Without the model there are no answers, so an interrupted download is retried until it works. */
  private async pullUntilDone(model: string): Promise<void> {
    for (;;) {
      try {
        while (!(await this.pullModel(model))) await new Promise((r) => setTimeout(r, PULL_SAVE_PAUSE_MS))
        return
      } catch (err) {
        if (this.stopped) throw err
        console.warn('[ollama] model download interrupted; retrying:', err)
        const why = /space/i.test(String(err)) ? 'The disk is full' : 'Check the internet connection'
        this.onSetup({ text: `The answer model could not be downloaded. ${why}; retrying automatically.` })
        await new Promise((r) => setTimeout(r, PULL_RETRY_MS))
        if (!this.stopped && !(await this.isOllamaRunning())) await this.spawnOllama().catch(() => {})
      }
    }
  }

  /** False when it stopped early to save the progress; call again to go on. */
  private async pullModel(model: string): Promise<boolean> {
    let startPercent: number | undefined
    // Streamed, so a slow download only fails when it stops making progress.
    const idle = createIdleAbortSignal(PULL_STALL_MS, PULL_STALL_MS)
    try {
      const res = await fetch(`${this.baseUrl}/api/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: model, stream: true }),
        signal: idle.signal
      })
      if (!res.ok || !res.body) throw new Error(`Failed to pull model ${model}: ${res.status}`)

      // Failures arrive as an {"error"} line in a 200 response; success is the last line.
      const decoder = new TextDecoder()
      let tail = ''
      for await (const chunk of res.body) {
        idle.progress()
        // Keep the last full line plus whatever has arrived of the next one.
        tail = (tail + decoder.decode(chunk, { stream: true })).split('\n').slice(-2).join('\n')
        const percent = tail.includes('\n') ? this.reportDownload(tail.split('\n')[0]) : undefined
        startPercent ??= percent
        // Leaving the loop closes the request.
        if (percent !== undefined && percent < 95 && percent - startPercent! >= PULL_SAVE_PERCENT) return false
      }
      const last = JSON.parse(tail.trim().split('\n').pop() || '{}') as { status?: string; error?: string }
      if (last.status !== 'success') throw new Error(`Failed to pull model ${model}: ${last.error ?? 'download ended early'}`)
      return true
    } finally {
      idle.dispose()
    }
  }

  /** Only the model file itself is worth showing; the other parts are a few KB. */
  private reportDownload(line: string): number | undefined {
    const { completed, total } = /"error"|^$/.test(line) ? {} : (JSON.parse(line) as { completed?: number; total?: number })
    if (!total || total < 1e8) return undefined
    const percent = Math.floor(((completed ?? 0) / total) * 100)
    if (percent === this.lastPercent) return percent
    this.lastPercent = percent
    this.onSetup({ text: `Downloading the answer model, ${(total / 1e9).toFixed(1)} GB (only once)`, percent })
    return percent
  }

  private async preloadModels(): Promise<void> {
    for (const model of this.modelNames) {
      try {
        const { response, dispose } = await this.generate(model, 'Hello', false, undefined, { connectMs: 120000, idleMs: 120000 }, { num_predict: 1 })
        dispose()
        if (response.ok) console.log(`Model ${model} preloaded into VRAM`)
        else console.warn(`Model ${model} failed to preload: ${response.status}`)
      } catch (err) {
        console.warn(`Model ${model} not yet loaded (will load on first use):`, err)
      }
    }
  }

  getBaseUrl(): string {
    return this.baseUrl
  }

  isReady(): boolean {
    return this.ready
  }

  isModelLoaded(model: string): boolean {
    return this.models.get(model) ?? false
  }

  async chat(
    model: string,
    messages: { role: string; content: string }[],
    stream = true,
    signal?: AbortSignal,
    timeouts?: { connectMs: number; idleMs: number },
    options?: OllamaGenerationOptions
  ): Promise<OllamaStream> {
    return this.streamRequest(`${this.baseUrl}/api/chat`, { model, messages, stream }, signal, timeouts, options)
  }

  async generate(
    model: string,
    prompt: string,
    stream = true,
    signal?: AbortSignal,
    timeouts?: { connectMs: number; idleMs: number },
    options?: OllamaGenerationOptions
  ): Promise<OllamaStream> {
    return this.streamRequest(`${this.baseUrl}/api/generate`, { model, prompt, stream }, signal, timeouts, options)
  }

  /**
   * Streams are bounded by connect/idle windows instead of a total-duration
   * timer: a long but steadily-producing answer must never be cut off, while
   * a stalled server is dropped quickly. The watchdog (and the caller's abort
   * signal) stay attached until the caller disposes the returned stream.
   */
  private async streamRequest(
    url: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    timeouts?: { connectMs: number; idleMs: number },
    options?: OllamaGenerationOptions,
    isRetry = false
  ): Promise<OllamaStream> {
    const maxConnectMs = timeouts?.connectMs ?? OLLAMA_CONNECT_MS
    const connectMs = this.isModelLoaded(String(payload.model)) ? Math.min(maxConnectMs, OLLAMA_LOADED_CONNECT_MS) : maxConnectMs
    const idleMs = timeouts?.idleMs ?? 30000
    const idle = createIdleAbortSignal(connectMs, idleMs, signal)
    const forced = this.forceGpu
    const body = {
      ...payload,
      // Granite reasons out loud first by default, which delays the answer by seconds.
      think: false,
      keep_alive: -1,
      options: { num_ctx: OLLAMA_NUM_CTX, ...(forced && { num_gpu: ALL_GPU_LAYERS }), ...stripUndefined(options) }
    }

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: idle.signal
      })
      if (forced && res.status >= 500) {
        idle.dispose()
        const reason = (await res.text()).slice(0, 200)
        // Too little GPU memory for the whole model: let Ollama split it. A
        // one-off crash gets a second try first, because splitting is slow and
        // lasts until the app restarts.
        this.forceGpu = !isRetry && !/memory/i.test(reason)
        console.warn(`[ollama] request failed (${reason}); retrying with ${this.forceGpu ? 'the full GPU' : 'automatic GPU layers'}`)
        return this.streamRequest(url, payload, signal, timeouts, options, true)
      }
      if (res.ok) {
        this.models.set(String(payload.model), true)
      }
      idle.progress() // headers arrived -- switch to the idle window
      return { response: res, progress: idle.progress, dispose: idle.dispose }
    } catch (err) {
      idle.dispose()
      if (err instanceof DOMException && err.name === 'TimeoutError') {
        throw new Error(`Ollama stream stalled at ${url} (${connectMs}/${idleMs}ms connect/idle)`)
      }
      if (!isRetry && !signal?.aborted && (err as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED') {
        // Ollama quit during the session. The retry reports it if this fails.
        this.models.set(String(payload.model), false)
        console.warn('[ollama] not running; starting it')
        await this.orphansKilled
        if (!(await this.isOllamaRunning())) await this.spawnOllama().catch(() => {})
        return this.streamRequest(url, payload, signal, timeouts, options, true)
      }
      throw err
    }
  }

  /** Part of the loaded model that is in GPU memory, 0 to 1. */
  async gpuShare(): Promise<number> {
    const res = await fetch(`${this.baseUrl}/api/ps`, { signal: AbortSignal.timeout(5000) })
    const { models } = (await res.json()) as { models?: { name: string; size: number; size_vram: number }[] }
    const loaded = models?.find((m) => this.modelNames.includes(m.name))
    return loaded ? loaded.size_vram / loaded.size : 0
  }

  async healthCheck(): Promise<{ ok: boolean; models: string[]; vramWarning?: string }> {
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) })
      const data = (await res.json()) as { models?: { name: string; size?: number }[] }
      return {
        ok: res.ok,
        models: data.models?.map((m) => m.name) || []
      }
    } catch {
      return { ok: false, models: [] }
    }
  }

  /** Windows keeps llama-server, with the model in GPU memory, when its Ollama dies. */
  private killOrphans(pid: number | undefined): Promise<void> {
    if (process.platform !== 'win32' || !pid) return Promise.resolve()
    const script =
      `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid} AND Name='llama-server.exe'" | ` +
      'ForEach-Object { Stop-Process -Force -Id $_.ProcessId }'
    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 10000 }, () => resolve())
    })
  }

  /** Stops Ollama only if this app started it. */
  stop(): void {
    this.stopped = true
    if (this.process) {
      if (process.platform === 'win32' && this.process.pid) {
        // The whole tree: killing only `ollama serve` can leave its
        // llama-server child holding the model in GPU memory.
        spawnSync('taskkill', ['/pid', String(this.process.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true })
      } else {
        this.process.kill('SIGTERM')
      }
      this.process = null
    }
    this.ready = false
  }
}
