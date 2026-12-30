import { ChildProcess, spawn } from 'child_process'
import { mkdtempSync, writeFileSync } from 'fs'
import { basename, dirname, join } from 'path'
import { tmpdir, cpus } from 'os'
import { BaseSTTEngine, EngineGoneError } from '../../shared/stt/sttProvider'
import { latencyTracer } from '../telemetry/LatencyTracer'
import { sttDebugEnabled } from '../sttDebug'
import { findFreePort } from '../freePort'

// Host threads for the server process. With a GPU build the CPU mostly feeds
// samples, but pinning to physical cores avoids hyperthread thrash on CPU
// fallback builds.
const SERVER_THREADS = Math.max(2, Math.floor(cpus().length / 2))

interface ServerConfig {
  /** Engine name for logs/status, e.g. "whisper-server-cuda". */
  name?: string
  modelPath: string
  binaryPath: string
  host?: string
  port?: number
  language?: string
  initialPrompt?: string
  noSpeechThreshold?: number
  inferenceTimeoutMs?: number
  /**
   * Transcribe a second of silence before reporting ready. GPU builds can
   * start and pass /health yet abort on the first kernel (unsupported GPU
   * generation, driver too old); this turns that into a start failure so the
   * engine chain moves on before the first question instead of after three
   * failed ones. It also warms the GPU kernels.
   */
  selfTest?: boolean
  /**
   * Vulkan builds: run the binary once (~0.25s, it exits on a missing model
   * after listing devices) and pass `--device` for the first discrete GPU.
   * ggml-vulkan keeps the driver's order, and on hybrid laptops that puts
   * the integrated GPU first: measured 1.7s per question on Iris Xe against
   * ~0.2s on the RTX 3050 next to it.
   */
  preferDiscreteGpu?: boolean
}

// 2.6 s measured on the first run after an install; too short means the slow GPU gets picked.
const DEVICE_PROBE_TIMEOUT_MS = 20000

/**
 * Index of the first discrete GPU in ggml-vulkan's device listing
 * ("ggml_vulkan: 1 = NVIDIA ... | uma: 0 | ..."), or undefined when there is
 * none and the default device should be kept.
 */
export function pickVulkanDevice(probeOutput: string): number | undefined {
  for (const m of probeOutput.matchAll(/ggml_vulkan: (\d+) = .*?\| uma: (\d)/g)) {
    if (m[2] === '0') return Number(m[1])
  }
  return undefined
}

// The first run on a PC also builds the driver's shader cache.
const SELF_TEST_TIMEOUT_MS = 60000
const WARM_UP_TIMEOUT_MS = 20000

// ~8s of 16kHz mono PCM; whisper degrades on longer chunks, so never POST more.
const MAX_CHUNK_BYTES = 256 * 1024

// Longest measured inference on the CPU build is ~9s for a full 8s chunk
// (bench/, 8-core laptop). 30s leaves >3x headroom for slower CPUs while a
// hung server no longer blocks every following segment for a full minute.
const DEFAULT_INFERENCE_TIMEOUT_MS = 30000
// GPU builds answer in 0.2-2s, so 10s of silence means the server hangs.
const GPU_INFERENCE_TIMEOUT_MS = 10000

// Respawn attempts after a crash; a server that came up gets a fresh budget.
const SPAWN_RETRIES = 3
const EXIT_WAIT_MS = 500

// Windows STATUS_DLL_NOT_FOUND: the binary cannot load at all (e.g. a CUDA
// build on a machine without the CUDA runtime). Respawning cannot fix that,
// so fail fast and let the engine chain fall back.
const DLL_NOT_FOUND_EXIT_CODES = new Set([0xc0000135, -1073741515])

interface InferenceResult {
  text?: string
  segments?: { text: string; no_speech_prob?: number; avg_logprob?: number }[]
}

export class WhisperServerProvider extends BaseSTTEngine {
  readonly name: string

  private process: ChildProcess | null = null
  private buffer: Buffer[] = []
  private pendingBuffer: Buffer[] = []
  private isRunning = false
  private busy = false
  private warmUpController: AbortController | null = null
  private tempDir: string | null = null
  private port = 8080
  private host = '127.0.0.1'

  private noSpeechThreshold: number
  private inferenceTimeoutMs: number
  private finalizePending = false
  private stopping = false
  private healthController: AbortController | null = null
  private abortController: AbortController | null = null
  private startPromise: Promise<void> | null = null
  /** Settles when the respawn after a crash is ready or has given up. */
  private respawn: Promise<void> | null = null
  /** Vulkan device chosen by the probe (preferDiscreteGpu); kept across respawns. */
  private gpuDevice: number | undefined

  constructor(private config: ServerConfig) {
    super()
    this.name = config.name ?? 'whisper-server'
    this.host = config.host || '127.0.0.1'
    this.port = config.port || 8080
    this.noSpeechThreshold = config.noSpeechThreshold ?? 0.6
    this.inferenceTimeoutMs = config.inferenceTimeoutMs ?? (config.selfTest ? GPU_INFERENCE_TIMEOUT_MS : DEFAULT_INFERENCE_TIMEOUT_MS)
  }

  private get baseUrl(): string {
    return `http://${this.host}:${this.port}`
  }

  async start(): Promise<void> {
    if (this.startPromise) return this.startPromise
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  private async doStart(): Promise<void> {
    // A crashed server may be coming back already; do not start a second one.
    await this.respawn
    this.stopping = false

    // Only a server this provider started: anything else answering on the port
    // would receive the interview audio.
    if (this.process && (await this.isHealthy())) {
      this.isRunning = true
      if (!this.tempDir) this.tempDir = mkdtempSync(join(tmpdir(), 'whisper-server-'))
      this.emit('ready')
      this.emit('status', { engine: this.name, error: null })
      return
    }

    this.buffer = []
    this.pendingBuffer = []
    this.busy = false
    this.finalizePending = false
    this.isRunning = true
    this.tempDir = mkdtempSync(join(tmpdir(), 'whisper-server-'))

    try {
      const wanted = this.config.port || 8080
      this.port = await findFreePort(this.host, wanted)
      if (this.port !== wanted) console.warn(`[${this.name}] port ${wanted} is in use; using ${this.port}`)
      if (this.config.preferDiscreteGpu && this.gpuDevice === undefined) {
        this.gpuDevice = await this.probeVulkanDevice()
      }
      await this.spawnServer(SPAWN_RETRIES)
      if (this.config.selfTest) await this.runSelfTest()
      this.emit('ready')
      this.emit('status', { engine: this.name, error: null })
    } catch (err) {
      // Reject so FallbackSTTEngine moves to the next engine. Emitting 'error'
      // here only worked by accident: with no listener yet EventEmitter threw
      // it, but on a restart the chain's listener swallowed it and a dead
      // engine was kept as current.
      this.stop()
      throw err instanceof Error ? err : new Error(String(err))
    }
  }

  private async probeVulkanDevice(): Promise<number | undefined> {
    const output = await new Promise<string>((resolve) => {
      let out = ''
      const proc = spawn(this.config.binaryPath, ['-m', 'device-probe-no-model.bin'], { stdio: ['ignore', 'pipe', 'pipe'] })
      const done = (): void => {
        clearTimeout(timer)
        resolve(out)
      }
      const timer = setTimeout(() => {
        proc.kill()
        done()
      }, DEVICE_PROBE_TIMEOUT_MS)
      proc.stdout?.on('data', (d: Buffer) => (out += d.toString()))
      proc.stderr?.on('data', (d: Buffer) => (out += d.toString()))
      proc.once('error', done)
      proc.once('exit', done)
    })
    const devices = [...output.matchAll(/ggml_vulkan: (\d+) = ([^|]*?)\s*\|/g)].map((m) => `${m[1]}: ${m[2]}`)
    // It got as far as the missing model without finding a GPU. It would run on
    // the CPU under GPU time limits; the CPU engine is next in the chain.
    if (!devices.length && /failed to initialize/.test(output)) throw new Error('no graphics card with a Vulkan driver')
    const picked = pickVulkanDevice(output)
    console.log(
      `[${this.name}] Vulkan devices: ${devices.join('; ') || 'none listed'} -> ` +
        (picked === undefined ? 'default device' : `device ${picked} (discrete)`)
    )
    return picked
  }

  /** One second of silence: enough to run every GPU kernel. */
  private transcribeSilence(signal = AbortSignal.timeout(SELF_TEST_TIMEOUT_MS)): Promise<Response> {
    const form = new FormData()
    form.append('file', new Blob([this.pcmToWav(Buffer.alloc(32000))], { type: 'audio/wav' }), 'silence.wav')
    form.append('response_format', 'json')
    return fetch(`${this.baseUrl}/inference?silence`, {
      method: 'POST',
      body: form,
      signal
    })
  }

  /**
   * Keeps the GPU at full clock while someone is speaking. After ~3 s idle an
   * RTX 3050 drops from 1650 to 210 MHz, and the next question then took
   * ~390 ms to transcribe instead of ~165 ms. GPU builds only (they are the
   * ones with a self-test): on the CPU this would take seconds.
   */
  async warmUp(): Promise<void> {
    if (!this.config.selfTest || !this.isRunning || this.busy || this.warmUpController) return
    const controller = new AbortController()
    this.warmUpController = controller
    const timer = setTimeout(() => controller.abort(), WARM_UP_TIMEOUT_MS)
    try {
      await (await this.transcribeSilence(controller.signal)).body?.cancel()
    } catch {
      /* aborted for a real request, or a broken server, which that request reports */
    } finally {
      clearTimeout(timer)
      this.warmUpController = null
    }
  }

  private async runSelfTest(): Promise<void> {
    const startedAt = Date.now()
    let res: Response
    try {
      res = await this.transcribeSilence()
    } catch (err) {
      throw new Error(`${this.name} self-test failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!res.ok) throw new Error(`${this.name} self-test failed: HTTP ${res.status}`)
    await res.body?.cancel()
    console.log(`[${this.name}] self-test ok (${Date.now() - startedAt}ms)`)
  }

  private async isHealthy(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(2000) })
      if (!res.ok) return false
      const body = await res.json() as { status?: string }
      return body.status === 'ok'
    } catch {
      return false
    }
  }

  private async spawnServer(retryCount: number, retryDelay = 0): Promise<void> {
    if (retryDelay > 0) {
      await new Promise(r => setTimeout(r, retryDelay))
    }
    if (this.stopping) return

    const args = [
      '-m', basename(this.config.modelPath),
      '-t', String(SERVER_THREADS),
      '-l', this.config.language || 'en',
      '--host', this.host,
      '--port', String(this.port)
    ]
    if (this.gpuDevice !== undefined) args.push('--device', String(this.gpuDevice))

    // whisper.cpp crashes on a path with letters outside ASCII ("C:\\Users\\José"),
    // so it runs in the model's folder and only gets the file name.
    const proc = spawn(this.config.binaryPath, args, {
      cwd: dirname(this.config.modelPath),
      stdio: ['ignore', 'pipe', 'pipe']
    })
    this.process = proc

    proc.stdout?.on('data', (d: Buffer) => {
      const line = d.toString().trim()
      if (line) console.log('[whisper-server]', line)
    })

    proc.stderr?.on('data', (d: Buffer) => {
      const line = d.toString().trim()
      if (line) console.log('[whisper-server]', line)
    })

    proc.on('error', (err) => {
      console.error('[whisper-server] spawn error:', err.message)
    })

    const serverReady = new Promise<void>((resolve, reject) => {
      const controller = new AbortController()
      let exited = false
      let ready = false
      proc.once('exit', (code) => {
        console.warn(`[whisper-server] exited with code ${code}`)
        // Stop this process's health polling; a respawn polls for itself.
        exited = true
        controller.abort()
        if (this.process === proc) this.process = null

        if (this.stopping) {
          reject(new Error('whisper-server stopped'))
          return
        }

        if (code !== null && DLL_NOT_FOUND_EXIT_CODES.has(code)) {
          reject(new Error(`${this.name} cannot load a required DLL (exit ${code}); not retrying`))
          return
        }

        // Crashes hours apart must not add up to "gave up" in a long session.
        const retries = ready ? SPAWN_RETRIES : retryCount
        if (retries > 0) {
          console.log(`[whisper-server] respawning (${retries} retries left)...`)
          this.emit('status', { engine: this.name, error: 'reconnecting' })
          const next = this.spawnServer(retries - 1, ready ? 0 : 2000)
          next.then(resolve, reject)
          if (ready) {
            this.respawn = next.then(
              () => {
                if (!this.stopping) this.emit('status', { engine: this.name, error: null })
              },
              (err) => {
                if (!this.stopping) this.emit('error', new EngineGoneError(err instanceof Error ? err.message : String(err)))
              }
            )
          }
        } else {
          reject(new Error('whisper-server exited and gave up retrying'))
        }
      })

      this.healthController = controller
      this.waitForHealth(30000, controller.signal)
        .then(() => {
          if (!this.stopping) {
            controller.abort()
            ready = true
            resolve()
          } else {
            reject(new Error('whisper-server stopped'))
          }
        })
        .catch((err) => {
          // The exit handler owns the outcome once the process has exited.
          if (exited) return
          // Health failed for THIS process — kill it so it can't linger on the port.
          proc.kill()
          if (this.process === proc) this.process = null
          reject(err instanceof Error ? err : new Error(String(err)))
        })
    })

    await serverReady
  }

  private async waitForHealth(timeoutMs: number, signal: AbortSignal): Promise<void> {
    const start = Date.now()
    let lastErr = ''

    while (Date.now() - start < timeoutMs && !signal.aborted) {
      try {
        const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(2000) })
        if (res.ok) {
          const body = await res.json() as { status?: string }
          if (body.status === 'ok') {
            console.log(`[whisper-server] Ready at ${this.baseUrl}`)
            return
          }
        }
      } catch {
        // server not ready yet
      }

      if (!lastErr) {
        lastErr = 'whisper-server did not become ready'
      }

      await new Promise(r => setTimeout(r, 200))
    }

    throw new Error(`whisper-server health check failed: ${lastErr}`)
  }

  cancel(): void {
    this.abortController?.abort()
    this.abortController = null
    this.busy = false
    this.buffer = []
    this.pendingBuffer = []
    this.finalizePending = false
  }

  stop(): void {
    this.isRunning = false
    this.busy = false
    this.stopping = true
    this.abortController?.abort()
    this.abortController = null
    this.healthController?.abort()
    this.healthController = null

    if (this.process) {
      this.process.kill()
      this.process = null
    }

    if (this.tempDir) {
      try {
        const fs = require('fs')
        fs.rmSync(this.tempDir, { recursive: true, force: true })
      } catch { /* ignore cleanup errors */ }
      this.tempDir = null
    }

    this.buffer = []
    this.pendingBuffer = []
    this.finalizePending = false
  }

  feedAudioChunk(chunk: Buffer): void {
    if (!this.isRunning) return

    if (this.busy) {
      this.pendingBuffer.push(chunk)
      return
    }

    this.buffer.push(chunk)
    this.flushIfReady()
  }

  finalize(): void {
    if (!this.isRunning) return
    this.finalizePending = true
    if (this.busy) return

    if (this.pendingBuffer.length > 0) {
      this.buffer.push(...this.pendingBuffer)
      this.pendingBuffer = []
    }
    if (this.buffer.length === 0) {
      this.finalizePending = false
      return
    }
    this.transcribeAccumulated(true)
  }

  private flushIfReady(): void {
    const totalBytes = this.buffer.reduce((sum, b) => sum + b.length, 0)
    if (totalBytes < 16000) return

    this.transcribeAccumulated()
  }

  private transcribeAccumulated(isFinal = false): void {
    if (!this.tempDir || this.buffer.length === 0) return

    this.busy = true

    const all = Buffer.concat(this.buffer)
    this.buffer = []

    if (all.length > MAX_CHUNK_BYTES) {
      // Send only the head of an oversized chunk; the tail stays queued so the
      // next flush/finalize transcribes it (whisper degrades on long audio).
      // The head is NOT the last piece: if it consumed finalizePending, the
      // tail would emit final=false, the SentenceDetector would fall through to
      // its silence timer and fire a second time, and the orchestrator would
      // abort the in-flight answer to restart on the tail alone.
      this.pendingBuffer.unshift(Buffer.from(all.subarray(MAX_CHUNK_BYTES)))
      this.transcribe(Buffer.from(all.subarray(0, MAX_CHUNK_BYTES)), isFinal, false)
      return
    }

    this.transcribe(all, isFinal)
  }

  private flushPending(isFinal = false): void {
    if (this.pendingBuffer.length === 0) return

    const totalBytes = this.pendingBuffer.reduce((sum, b) => sum + b.length, 0)
    if (totalBytes < 8000) {
      this.buffer.push(...this.pendingBuffer)
      this.pendingBuffer = []
      if (isFinal) {
        this.transcribeAccumulated(true)
      }
      return
    }

    this.buffer.push(...this.pendingBuffer)
    this.pendingBuffer = []
    this.transcribeAccumulated(isFinal)
  }

  private async transcribe(pcm16: Buffer, isFinal: boolean, isLastPiece = true): Promise<void> {
    // whisper-server runs one request at a time and drops one whose client left.
    this.warmUpController?.abort()
    const wav = this.pcmToWav(pcm16)
    const controller = new AbortController()
    this.abortController = controller

    try {
      latencyTracer.markSttStage('T2')
      let result: InferenceResult
      try {
        result = await this.infer(wav, controller.signal)
      } catch (err) {
        if (controller.signal.aborted) return
        // The server crashed or hangs. The audio is still here, so a late
        // answer beats a lost question: bring the server back and ask again.
        console.warn(`[whisper-server] /inference failed (${err instanceof Error ? err.message : String(err)}); retrying once`)
        await this.recover(err instanceof Error && err.name === 'TimeoutError')
        if (controller.signal.aborted) return
        result = await this.infer(wav, controller.signal)
      }
      latencyTracer.markSttStage('T3')
      const segments = result.segments || []
      const kept: string[] = []
      for (const seg of segments) {
        const nsp = seg.no_speech_prob ?? 0
        const lp = seg.avg_logprob ?? 0
        const segText = seg.text?.trim() || ''
        // OpenAI's joint rule: high no_speech_prob alone misclassifies real but
        // uncertain speech (e.g. "…with Gen AI." at nsp=0.84). Drop only when the
        // decoder ALSO lacks confidence (avg_logprob < -1).
        if (nsp > this.noSpeechThreshold && lp < -1.0) {
          console.log(`[whisper] dropped non-speech (nsp=${nsp.toFixed(3)} lp=${lp.toFixed(2)})${sttDebugEnabled() ? `: "${segText}"` : ''}`)
          continue
        }
        if (segText) kept.push(segText)
      }
      if (kept.length > 0) {
        // Only the last piece of a split may consume finalizePending.
        const shouldFinalize = isLastPiece && (isFinal || this.finalizePending)
        if (isLastPiece) this.finalizePending = false
        const text = kept.join(' ').trim()
        console.log(`[whisper] ${sttDebugEnabled() ? `text="${text}" ` : ''}(${segments.length} segs, ${kept.length} kept)`)
        this.emit('transcript', text, shouldFinalize)
      }
    } catch (err) {
      // Explicit cancels are silent (engine state already reset).
      if (!controller.signal.aborted) this.emit('error', err instanceof Error ? err : new Error(String(err)))
    } finally {
      // A cancelled/stale transcribe must not clobber a newer session's busy state.
      if (this.abortController === controller) {
        this.abortController = null
        this.busy = false
        this.flushPending(isFinal || this.finalizePending)
      }
    }
  }

  private async infer(wav: Buffer, cancelled: AbortSignal): Promise<InferenceResult> {
    const form = new FormData()
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'chunk.wav')
    form.append('response_format', 'verbose_json')
    if (this.config.initialPrompt) {
      form.append('prompt', this.config.initialPrompt)
    }

    const res = await fetch(`${this.baseUrl}/inference`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.any([cancelled, AbortSignal.timeout(this.inferenceTimeoutMs)])
    })
    if (!res.ok) throw new Error(`whisper-server returned ${res.status}`)
    return (await res.json()) as InferenceResult
  }

  /** Waits for a crashed server's respawn; a hung one is killed first. */
  private async recover(hung: boolean): Promise<void> {
    const proc = this.process
    if (proc) {
      // The failed request can arrive just before the exit event does.
      const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()))
      if (hung) proc.kill()
      await Promise.race([exited, new Promise((r) => setTimeout(r, EXIT_WAIT_MS))])
    }
    await this.respawn
  }

  private pcmToWav(pcm: Buffer): Buffer {
    const sampleRate = 16000
    const bitsPerSample = 16
    const channels = 1
    const dataSize = pcm.length
    const headerSize = 44
    const totalSize = headerSize + dataSize

    const wav = Buffer.alloc(totalSize)
    let offset = 0

    wav.write('RIFF', offset); offset += 4
    wav.writeUInt32LE(totalSize - 8, offset); offset += 4
    wav.write('WAVE', offset); offset += 4
    wav.write('fmt ', offset); offset += 4
    wav.writeUInt32LE(16, offset); offset += 4
    wav.writeUInt16LE(1, offset); offset += 2
    wav.writeUInt16LE(channels, offset); offset += 2
    wav.writeUInt32LE(sampleRate, offset); offset += 4
    wav.writeUInt32LE(sampleRate * channels * bitsPerSample / 8, offset); offset += 4
    wav.writeUInt16LE(channels * bitsPerSample / 8, offset); offset += 2
    wav.writeUInt16LE(bitsPerSample, offset); offset += 2
    wav.write('data', offset); offset += 4
    wav.writeUInt32LE(dataSize, offset); offset += 4
    pcm.copy(wav, offset)

    return wav
  }
}
