import type { STTEngine } from '../shared/stt/sttProvider'
import { OLLAMA_MODEL, OllamaService, SetupStatus } from './llm/OllamaService'

/** Exit codes of `--setup`, read by build/installer.nsh. */
export const SETUP_OK = 0
export const SETUP_FAILED = 1
export const SETUP_SLOW = 2
export const SETUP_SKIPPED = 3

// The next start of the app goes on with the download.
const DOWNLOAD_STALL_MS = 180000
const ANSWER_TIMEOUTS = { connectMs: 180000, idleMs: 60000 }

type SetupOllama = Pick<OllamaService, 'start' | 'stop' | 'chat' | 'gpuShare'>

export interface SetupDeps {
  stt: STTEngine
  createOllama: (onSetup: (status: SetupStatus) => void) => SetupOllama
  /** One line for the installer window; `canSkip` while skipDownload has an effect. */
  report: (text: string, percent?: number, canSkip?: boolean) => void
  /** Resolves when the user does not want to wait for the download. */
  skipDownload?: Promise<void>
}

/** Downloads what is missing, then tests speech and answers with the parts the app itself uses. */
export async function runSetup({ stt, createOllama, report, skipDownload }: SetupDeps): Promise<number> {
  let ollama: SetupOllama | undefined
  try {
    report('Testing speech recognition...')
    const speech = await startSpeech(stt)
    console.log('[setup] speech engine:', speech)
    if (speech === 'none') throw new Error('Speech recognition could not start. An antivirus program may be blocking it.')

    report('Starting the answer engine...')
    let gaveUp: (err: Error) => void = () => {}
    const stalled = new Promise<never>((_, reject) => (gaveUp = reject))
    let timer: NodeJS.Timeout | undefined
    let diskFull = false
    ollama = createOllama((status) => {
      if (!status) return clearTimeout(timer)
      diskFull = status.text.includes('disk is full')
      report(status.percent === undefined ? status.text : `${status.text}: ${status.percent}%`, status.percent, true)
      // Failed attempts report too, but without a percentage.
      if (timer && status.percent === undefined) return
      clearTimeout(timer)
      timer = setTimeout(
        () => gaveUp(new Error(`The answer model could not be downloaded. ${diskFull ? 'Free about 3 GB on the disk' : 'Check the internet connection'}, then start Interview Assistant: it continues the download.`)),
        DOWNLOAD_STALL_MS
      )
    })
    const skipped = skipDownload?.then(() => 'skipped') ?? stalled
    try {
      if ((await Promise.race([ollama.start(), stalled, skipped])) === 'skipped') {
        report('Download skipped. Interview Assistant downloads the answer model when you start it.')
        return SETUP_SKIPPED
      }
    } finally {
      clearTimeout(timer)
    }

    report('Testing an answer...')
    const answer = await ask(ollama)
    if (!answer) throw new Error('The answer model did not answer the test question.')
    const gpuShare = await ollama.gpuShare()
    console.log(`[setup] answer model on the GPU: ${Math.round(gpuShare * 100)}%`)

    if (gpuShare < 0.5 || !/vulkan|cuda/.test(speech)) {
      report(
        'Interview Assistant works, but it cannot use the graphics card fully, so answers will be slow. ' +
          'Install the current graphics driver (Windows Update, or the website of NVIDIA, AMD or Intel) and start the app again.'
      )
      return SETUP_SLOW
    }
    report('Interview Assistant is ready.')
    return SETUP_OK
  } catch (err) {
    console.error('[setup] failed:', err)
    report(err instanceof Error ? err.message : String(err))
    return SETUP_FAILED
  } finally {
    stt.stop()
    ollama?.stop()
  }
}

/** Name of the engine that started, "none" when all failed. */
async function startSpeech(stt: STTEngine): Promise<string> {
  let engine = 'none'
  stt.on('status', (status) => (engine = status.engine))
  stt.on('error', () => {}) // reported through the status; unhandled, it would throw
  await stt.start()
  return engine
}

async function ask(ollama: SetupOllama): Promise<string> {
  const messages = [
    { role: 'system', content: 'Answer in one short sentence.' },
    { role: 'user', content: 'What is Node.js?' }
  ]
  const { response, dispose } = await ollama.chat(OLLAMA_MODEL, messages, false, undefined, ANSWER_TIMEOUTS, { num_predict: 60 })
  try {
    if (!response.ok) throw new Error(`The answer model could not be started (${response.status}).`)
    const answer = ((await response.json()) as { message?: { content?: string } }).message?.content?.trim() ?? ''
    console.log('[setup] test answer:', answer)
    return answer
  } finally {
    dispose()
  }
}
