import { BrowserWindow } from 'electron'
import { IPC } from '../../shared/ipcChannels'
import { RouterService, RouterOutput, configureProjectKeywords, setRouterProjectList } from '../llm/RouterService'
import { LlmOrchestrator } from '../llm/LlmOrchestrator'
import { ContextService, PromptTurn } from '../context/ContextService'
import { DatabaseService } from '../db/DatabaseService'
import { ProjectCatalogService } from '../docs/ProjectCatalogService'
import type { GenerationRequest } from '../llm/LlmProvider'
import { TokenBatcher } from '../llm/TokenBatcher'
import { SYSTEM_PROMPTS, NO_PROJECT_MESSAGE, answerPrefill, formatReminder } from './SystemPrompts'
import { AnswerSanitizer } from '../context/AnswerSanitizer'
import { isSimilarTranscript } from './transcriptSimilarity'
import { isChitChat } from './chitChat'
import { describeError } from '../llm/errors'
import { latencyTracer } from '../telemetry/LatencyTracer'
import { sttDebugEnabled } from '../sttDebug'

const GENERIC_QUERY_PATTERN = /^(everything|explain|tell me more|tell me about it|more|all of it|all|go on|continue|elaborate)\.?$/i

export type TranscriptSource = 'stt' | 'user'

type Detection = ReturnType<typeof RouterService.detectProjectScored>

interface AnswerPlan {
  isQuestion: boolean
  route: RouterOutput
  detection: Detection
  pinnedProjectId: string | null
  resolved: { projectId: string | null; switched: boolean }
  promptQuery: string
  contextTexts: string[]
  needsProjectSelection: boolean
}

/** An answer started before its question was committed. Nothing is shown yet. */
interface Speculation {
  /** The exact prompt; the commit may only take over an identical one. */
  key: string
  abort: AbortController
  first: Promise<IteratorResult<string, unknown>>
  gen: AsyncGenerator<string, unknown, void>
}

export class Orchestrator {
  private routerService: RouterService
  private contextService: ContextService
  private dbService: DatabaseService
  private llmOrchestrator: LlmOrchestrator
  private window: BrowserWindow | null = null
  private isProcessing = false
  private currentAbort: AbortController | null = null
  private lastProcessedTranscript: string | null = null
  /** Spoken questions waiting for the current answer; they are answered together. */
  private queuedTranscript: string | null = null
  private tokenBatcher = new TokenBatcher()
  private generationCounter = 0
  private projectCatalog: ProjectCatalogService
  private activeProjectId: string | null = null
  private maxTokens: number
  private temperature: number
  private groundedTemperature: number
  private routerLlmEnabled: boolean
  private speculation: Speculation | null = null
  private speculationId = 0

  constructor(
    llmOrchestrator: LlmOrchestrator,
    projectCatalog: ProjectCatalogService,
    options: { routerLlmEnabled?: boolean; maxTokens?: number; temperature?: number; groundedTemperature?: number } = {}
  ) {
    this.llmOrchestrator = llmOrchestrator
    this.projectCatalog = projectCatalog
    // Until Ollama options were forwarded, no cap reached the local model
    // (median answer 295 tokens, one runaway of 35,800). With every mandated
    // section now filled, 512 cut off 36% of answers in the bench suite; 768
    // cut off 10% and still bounds a runaway to ~7s.
    this.maxTokens = options.maxTokens ?? 768
    this.temperature = options.temperature ?? 0.7
    // Answers built on [PROJECT CONTEXT] describe the candidate's own work, so
    // invented details are the costliest error. 0.3 halved project answers
    // naming tech absent from the context in the bench prompt experiment
    // (12/20 -> 6/20) and lowered it in the full suite (9/20 -> 7/20).
    this.groundedTemperature = options.groundedTemperature ?? 0.3
    this.routerLlmEnabled = options.routerLlmEnabled ?? false
    this.routerService = new RouterService(llmOrchestrator.getRouter(), {
      llmEnabled: this.routerLlmEnabled
    })
    this.dbService = new DatabaseService()
    this.contextService = new ContextService(this.dbService)

    this.configureRouter()
    this.projectCatalog.onUpdate(() => this.configureRouter())

    // Tell the UI when the selected model (Groq) failed and Ollama answered.
    this.llmOrchestrator.onFallback((event) => {
      this.window?.webContents.send(IPC.ANSWER_FALLBACK, event)
    })
  }

  private configureRouter(): void {
    configureProjectKeywords(this.projectCatalog.getKeywordEntries())
    setRouterProjectList(this.projectCatalog.listProjectsForPrompt())
  }

  setActiveProject(projectId: string | null): void {
    this.activeProjectId = projectId
  }

  setGenerationModel(model: 'ollama' | 'groq'): void {
    this.cancelSpeculation()
    this.llmOrchestrator.setGenerationModel(model)
  }

  getActiveProject(): string | null {
    return this.activeProjectId
  }

  setWindow(win: BrowserWindow | null): void {
    this.window = win
    this.tokenBatcher.setWindow(win)
  }

  async startInterview(title = ''): Promise<void> {
    await this.contextService.startNewInterview(title)
  }

  async processTranscript(transcript: string, source: TranscriptSource = 'stt'): Promise<void> {
    const normalized = transcript.trim().toLowerCase()

    // Spoken remarks with nothing to answer ("Okay, great.") are dropped here,
    // before the queue: they would otherwise be answered together with a real
    // question waiting behind the current answer. Typed input is
    // always answered -- the user typed it on purpose.
    if (source === 'stt' && isChitChat(transcript)) {
      console.log('[route-skip] chit-chat', sttDebugEnabled() ? JSON.stringify({ transcript: transcript.slice(0, 80) }) : '')
      return
    }

    if (this.isProcessing && this.lastProcessedTranscript &&
        isSimilarTranscript(this.lastProcessedTranscript, normalized)) {
      return
    }
    if (!this.window) return

    // A spoken question never cancels the answer already streaming: aborting
    // mid-stream sends ANSWER_RESET with no ANSWER_DONE, so the partial answer
    // vanishes without ever entering history. Queue it and run it when the
    // current answer finishes. Typed input still pre-empts, because a person
    // typing is deliberately overriding what is on screen.
    if (this.isProcessing && source === 'stt') {
      // Joined, so three quick questions do not lose the middle one. A repeated
      // question replaces itself.
      const waiting = this.queuedTranscript
      this.queuedTranscript = waiting && !isSimilarTranscript(waiting, transcript) ? `${waiting} ${transcript}` : transcript
      return
    }

    // Every transcript starts a new generation that supersedes the previous
    // one; stale generations may no longer stream tokens or emit ANSWER_DONE.
    const genId = ++this.generationCounter
    this.tokenBatcher.setActive(genId)
    this.currentAbort?.abort()
    this.currentAbort = null
    this.isProcessing = true
    this.lastProcessedTranscript = normalized

    const abort = new AbortController()
    this.currentAbort = abort

    // Adopt the STT-side marks (T0-T3) recorded before a genId existed.
    latencyTracer.adoptStt(genId)
    latencyTracer.mark(genId, 'T4')

    try {
      this.sendStatus('processing')

      const plan = await this.planAnswer(transcript)
      // Even a remark that is not a question can name the project to pin.
      this.applyProjectSwitch(plan)
      if (!plan.isQuestion) return
      const { route: routeResult, detection, pinnedProjectId, resolved, contextTexts } = plan

      console.log('[route]', JSON.stringify({
        ...(sttDebugEnabled() && { transcript: transcript.slice(0, 140), refined_query: routeResult.refined_query }),
        category: routeResult.category,
        project_id: routeResult.project_id,
        pinned: pinnedProjectId,
        resolved: resolved.projectId,
        detection: {
          id: detection.id,
          hits: detection.hits,
          confident: detection.confident,
          ambiguous: detection.ambiguous
        }
      }))

      if (plan.needsProjectSelection) {
        this.respondWithoutModel(transcript, NO_PROJECT_MESSAGE, genId)
        return
      }

      const { systemExtra, turns } = await this.contextService.buildPrompt(
        plan.promptQuery,
        contextTexts
      )

      await this.generateAndStream(
        routeResult,
        systemExtra,
        turns,
        transcript,
        abort.signal,
        genId,
        contextTexts.length > 0
      )

    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return
      }
      this.window?.webContents.send(IPC.ANSWER_ERROR, describeError(err))
    } finally {
      if (this.tokenBatcher.isActive(genId)) {
        this.cancelSpeculation()
        this.isProcessing = false
        this.lastProcessedTranscript = null
        this.sendStatus('idle')
        this.drainQueuedTranscript()
      }
    }
  }

  /**
   * Routes a transcript and picks its project context. No side effects: it also
   * runs for speculative answers, whose question may never be committed.
   */
  private async planAnswer(transcript: string): Promise<AnswerPlan> {
    const pinnedProjectId = this.activeProjectId
    const detection = RouterService.detectProjectScored(transcript)

    // Resolve which project (if any) this turn is about, honoring the
    // decision table: pinned unless explicitly/confidently overridden.
    const resolved = this.resolveProject(pinnedProjectId, detection)

    let routeResult = await this.routerService.route(transcript)

    // Generic follow-ups ("everything", "explain") answer the active
    // project instead of drifting to the last history topic.
    if (
      GENERIC_QUERY_PATTERN.test(routeResult.refined_query.trim()) ||
      GENERIC_QUERY_PATTERN.test(transcript.trim())
    ) {
      const targetProject = resolved.projectId
      if (targetProject) {
        const project = this.projectCatalog.getById(targetProject)
        routeResult = {
          ...routeResult,
          category: 'project_specific',
          refined_query: `Explain the ${project?.title ?? 'selected project'} comprehensively.`
        }
      }
    } else if (
      detection.id === null &&
      (RouterService.referencesActiveProject(routeResult.refined_query) ||
        RouterService.referencesActiveProject(transcript))
    ) {
      // Pronominal reference ("explain this project architecture") names no
      // keyword, so detection sees nothing and heuristic routing classifies
      // it as system_design/general — the model then answers with no
      // [PROJECT CONTEXT] and hallucinates. Force the pinned project; when
      // nothing is pinned, project_specific routes to the clarify block
      // instead of an invented answer.
      routeResult = { ...routeResult, category: 'project_specific' }
    }

    const isProjectQuery = RouterService.shouldInjectProjectContext(detection, routeResult.category)

    let contextTexts: string[] = []
    let needsProjectSelection = false
    let promptQuery = routeResult.refined_query

    if (isProjectQuery) {
      const projectId = resolved.projectId ?? routeResult.project_id
      const block = projectId && this.projectCatalog.has(projectId)
        ? this.projectCatalog.getPromptBlock(projectId)
        : undefined
      if (block) {
        contextTexts = [block]
        // "Explain that project" / "the selected project" does not tell the
        // local model which project is meant: with the block injected it
        // still asked "which project is it?" in 3/3 runs. Naming the
        // project in the question turn fixed that (3/3 answered).
        const title = this.projectCatalog.getById(projectId!)?.title
        if (title) promptQuery = `${promptQuery} (Project: ${title})`
        // A named project's facts belong in the project template. Routed by
        // keyword to system_design instead, the mandated "## Database"
        // section made the model invent databases for the project
        // (MongoDB/PostgreSQL in 5/5 bench runs of one question). The
        // behavioral STAR template stays: it is grounded in the context too.
        if (routeResult.category === 'coding' || routeResult.category === 'system_design' || routeResult.category === 'general') {
          routeResult = { ...routeResult, category: 'project_specific' }
        }
      } else if (routeResult.category === 'project_specific') {
        // A question about "your project" with nothing pinned or named, or
        // with a project that is no longer in the catalog.
        // The model was asked to reply with a fixed sentence here and did
        // so in only 3/5 measured runs (the others invented a project), so
        // the reply is now deterministic.
        needsProjectSelection = true
      }
    }

    return { isQuestion: routeResult.is_question, route: routeResult, detection, pinnedProjectId, resolved, promptQuery, contextTexts, needsProjectSelection }
  }

  /**
   * Starts answering a question that is still waiting out the continuation
   * window, so the model's start-up time overlaps that wait. processTranscript()
   * takes the answer over if the question is committed unchanged; null (the
   * speaker carried on) or a different text discards it.
   *
   * Local Ollama only: on Groq a discarded answer would spend the rate limit.
   */
  async speculate(transcript: string | null): Promise<void> {
    this.cancelSpeculation()
    if (!transcript || this.isProcessing || this.routerLlmEnabled || isChitChat(transcript)) return
    if (this.llmOrchestrator.getGenerationModel() !== 'ollama') return

    const id = this.speculationId
    const plan = await this.planAnswer(transcript)
    if (!plan.isQuestion || plan.needsProjectSelection) return
    const { systemExtra, turns } = await this.contextService.buildPrompt(plan.promptQuery, plan.contextTexts)
    if (id !== this.speculationId || this.isProcessing) return

    const { request } = this.buildRequest(plan.route, systemExtra, turns, plan.contextTexts.length > 0)
    const abort = new AbortController()
    const gen = this.llmOrchestrator.getGenerationChain().generate({ ...request, signal: abort.signal })
    // The first next() sends the request; later tokens wait in the stream.
    const first = gen.next()
    first.catch(() => {}) // reported when, and only if, the answer is taken over
    this.speculation = { key: JSON.stringify(request), abort, first, gen }
  }

  private cancelSpeculation(): void {
    this.speculationId++
    const spec = this.speculation
    this.speculation = null
    if (!spec) return
    spec.abort.abort()
    spec.gen.return(undefined).catch(() => {})
  }

  /** The speculative answer to exactly this request, or null (and it is dropped). */
  private takeSpeculation(request: GenerationRequest, signal?: AbortSignal): AsyncGenerator<string, unknown, void> | null {
    const spec = this.speculation
    if (!spec || spec.key !== JSON.stringify(request)) {
      this.cancelSpeculation()
      return null
    }
    this.speculation = null
    signal?.addEventListener('abort', () => spec.abort.abort(), { once: true })
    return (async function* () {
      const first = await spec.first
      if (first.done) return
      yield first.value
      yield* spec.gen
    })()
  }

  /** Runs the questions that arrived while an answer was still streaming. */
  private drainQueuedTranscript(): void {
    const queued = this.queuedTranscript
    this.queuedTranscript = null
    if (!queued) return
    void this.processTranscript(queued, 'stt')
  }

  private resolveProject(
    pinnedProjectId: string | null,
    detection: { id: string | null; confident: boolean; ambiguous: boolean }
  ): { projectId: string | null; switched: boolean } {
    if (detection.ambiguous) {
      // Tied multi-match — keep pinned (if any); otherwise fall through to clarify.
      return { projectId: pinnedProjectId, switched: false }
    }
    if (detection.id === null) {
      return { projectId: pinnedProjectId, switched: false }
    }
    if (pinnedProjectId === detection.id) {
      return { projectId: pinnedProjectId, switched: false }
    }
    if (pinnedProjectId !== null && detection.confident) {
      return { projectId: detection.id, switched: true }
    }
    if (pinnedProjectId !== null && !detection.confident) {
      return { projectId: pinnedProjectId, switched: false }
    }
    if (detection.confident) {
      return { projectId: detection.id, switched: true }
    }
    // No pinned project + weak single-token mention → one-turn override, non-sticky.
    return { projectId: detection.id, switched: false }
  }

  private applyProjectSwitch({ pinnedProjectId: from, resolved, detection }: AnswerPlan): void {
    if (resolved.switched) {
      this.activeProjectId = resolved.projectId
      console.log(from ? '[project] switched' : '[project] first pin', JSON.stringify({ from, to: resolved.projectId }))
    } else if (from !== null && detection.id !== null && detection.id !== from && !detection.ambiguous) {
      console.log('[project] weak mention ignored', JSON.stringify({ mentioned: detection.id, pinned: from }))
    }
  }

  /** Shows a fixed reply through the normal answer channel, without the LLM. */
  private respondWithoutModel(transcript: string, text: string, genId: number): void {
    if (!this.window || !this.tokenBatcher.isActive(genId)) return
    this.window.webContents.send(IPC.ANSWER_RESET)
    this.window.webContents.send(IPC.TRANSCRIPT_FINAL, transcript)
    this.pushToken(text, genId)
    this.flushTokenBuffer(genId)
    this.window.webContents.send(IPC.ANSWER_DONE, { question: transcript })
  }

  private pushToken(token: string, genId: number): void {
    this.tokenBatcher.push(token, genId)
  }

  private flushTokenBuffer(genId: number): void {
    this.tokenBatcher.flush(genId)
  }

  private buildRequest(
    route: RouterOutput,
    systemExtra: string,
    turns: PromptTurn[],
    grounded: boolean
  ): { request: GenerationRequest; prefill: string } {
    const intro = this.projectCatalog.getIntroduction()
    const introBlock = intro?.summary
      ? `<about>\n${intro.summary}\n</about>\n`
      : ''
    const systemPrompt =
      introBlock +
      (systemExtra ? systemExtra + '\n' : '') +
      (SYSTEM_PROMPTS[route.category] || SYSTEM_PROMPTS.general)

    // Format reminder on the final user turn + an assistant prefill opening
    // the first mandated heading (see formatReminder in SystemPrompts) --
    // except for answers grounded in [PROJECT CONTEXT]. Forcing every
    // project section ("## Architecture & Tech Stack", ...) made the local
    // model fill them with invented technology: 14/40 project answers named
    // tech absent from the context with forcing, 0/40 without (bench prompt
    // experiment, temperature 0.3). For the candidate's own work, correct
    // facts outweigh the heading format.
    const category = SYSTEM_PROMPTS[route.category] ? route.category : 'general'
    const prefill = grounded ? '' : answerPrefill(category)
    const last = turns[turns.length - 1]
    const messages: { role: string; content: string }[] = grounded
      ? [{ role: 'system', content: systemPrompt }, ...turns]
      : [
          { role: 'system', content: systemPrompt },
          ...turns.slice(0, -1),
          { ...last, content: last.content + formatReminder(category) },
          { role: 'assistant', content: prefill }
        ]

    return {
      request: {
        model: route.category,
        messages,
        stream: true,
        maxTokens: this.maxTokens,
        temperature: grounded ? this.groundedTemperature : this.temperature
      },
      prefill
    }
  }

  private async generateAndStream(
    route: RouterOutput,
    systemExtra: string,
    turns: PromptTurn[],
    transcript: string,
    signal?: AbortSignal,
    genId = 0,
    grounded = false
  ): Promise<string> {
    if (!this.window) return ''
    // A stale generation must not clobber the display of a newer question.
    if (!this.tokenBatcher.isActive(genId)) return ''

    const { request, prefill } = this.buildRequest(route, systemExtra, turns, grounded)

    this.window.webContents.send(IPC.ANSWER_RESET)
    this.window.webContents.send(IPC.TRANSCRIPT_FINAL, transcript)

    latencyTracer.mark(genId, 'T5')

    const gen =
      this.takeSpeculation(request, signal) ??
      this.llmOrchestrator.getGenerationChain().generate({ ...request, signal })

    // Defense-in-depth: strip prompt markers / history / question echoes the
    // model might reproduce (primary defense is the multi-turn prompt shape).
    const sanitizer = new AnswerSanitizer({ refinedQuery: route.refined_query, skipLeadingLine: prefill })

    let fullAnswer = ''
    let seenFirstToken = false
    const emitLine = (line: string): void => {
      // The prefilled heading is shown together with the model's first real
      // output, so "first visible token" still measures the model.
      if (!fullAnswer) line = prefill + line
      fullAnswer += line
      this.pushToken(line, genId)
    }

    for await (const token of gen) {
      if (signal?.aborted || !this.tokenBatcher.isActive(genId)) {
        return fullAnswer
      }
      if (!seenFirstToken) {
        seenFirstToken = true
        latencyTracer.mark(genId, 'T6')
      }
      for (const line of sanitizer.push(token)) emitLine(line)
    }
    for (const line of sanitizer.flush()) emitLine(line)

    // A cancelled generation ends "cleanly" from the provider's perspective;
    // only an actually-live generation may finalize.
    if (signal?.aborted || !this.tokenBatcher.isActive(genId)) {
      return fullAnswer
    }

    this.flushTokenBuffer(genId)
    this.window?.webContents.send(IPC.ANSWER_DONE, { question: transcript })

    const report = latencyTracer.report(genId)
    if (report) {
      console.log(latencyTracer.formatReport(report))
      this.window?.webContents.send(IPC.LATENCY_REPORT, {
        genId: report.genId,
        deltas: report.deltas
      })
    }

    this.contextService.addInteraction(
      route.refined_query || transcript,
      fullAnswer
    )

    console.log('[answer]', JSON.stringify({
      category: route.category,
      project_id: route.project_id,
      length: fullAnswer.length
    }))

    return fullAnswer
  }

  private sendStatus(status: string): void {
    this.window?.webContents.send(IPC.STATUS_UPDATE, { status })
  }

  destroy(): void {
    this.cancelSpeculation()
    this.dbService.close()
  }
}
