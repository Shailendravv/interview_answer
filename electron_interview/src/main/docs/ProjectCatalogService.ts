import { app } from 'electron'
import { readFileSync, watch, existsSync, copyFileSync, renameSync, writeFileSync, FSWatcher } from 'fs'
import { join } from 'path'
import {
  ProjectBundle,
  ProjectConcept,
  ProjectListPayload,
  ProjectCardData
} from './projectsTypes'
import { buildInterviewScript } from './interviewScript'
import type { InterviewScript } from '../../shared/interviewScript'
import type { ProjectsChange } from '../../shared/projectsChange'
import {
  ProjectDetectionEntry,
  buildDetectionPatterns,
  scoreDetection
} from './detection'

export interface ProjectKeywordEntry extends ProjectDetectionEntry {}

const REFRESH_DEBOUNCE_MS = 300

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(text).filter(Boolean) : [])

export class ProjectCatalogService {
  private bundle: ProjectBundle = { introduction: { name: '', title: '', summary: '', skills: [] }, projects: [] }
  private index = new Map<string, ProjectConcept>()
  private promptBlocks = new Map<string, string>()
  private scripts = new Map<string, InterviewScript>()
  private keywordEntries: ProjectKeywordEntry[] = []
  private watcher: FSWatcher | null = null
  private reloadTimer: NodeJS.Timeout | null = null
  private listeners = new Set<() => void>()
  private jsonPath: string

  constructor() {
    this.jsonPath = this.resolveJsonPath()
    this.load()
    this.startWatching()
  }

  private resolveJsonPath(): string {
    if (app.isPackaged) {
      const userDataPath = join(app.getPath('userData'), 'projects.json')
      if (existsSync(userDataPath)) return userDataPath
      const bundledPath = join(process.resourcesPath, 'projects.json')
      if (existsSync(bundledPath)) {
        try {
          copyFileSync(bundledPath, userDataPath)
          return userDataPath
        } catch { /* fall through to bundled (read-only) */ }
      }
      return userDataPath
    }

    const candidates = [
      join(app.getAppPath(), 'projects.json'),
      join(__dirname, '../../projects.json'),
      join(__dirname, '../../../projects.json'),
      join(process.cwd(), 'projects.json')
    ]
    for (const candidate of candidates) {
      try {
        readFileSync(candidate, 'utf-8')
        return candidate
      } catch { /* try next */ }
    }
    return candidates[0]
  }

  private load(): void {
    try {
      const raw = readFileSync(this.jsonPath, 'utf-8')
      const parsed = JSON.parse(raw) as ProjectBundle
      if (parsed && Array.isArray(parsed.projects) && parsed.introduction) {
        this.bundle = parsed
      } else {
        console.warn('[projects] projects.json missing "introduction" or "projects" — using empty catalog')
      }
    } catch (err) {
      console.error('[projects] Failed to parse projects.json:', err)
    }
    this.rebuildIndexes()
  }

  private rebuildIndexes(): void {
    this.index.clear()
    this.promptBlocks.clear()
    this.scripts.clear()
    this.keywordEntries = []

    for (const project of this.bundle.projects) {
      this.index.set(project.id, project)
      this.promptBlocks.set(project.id, this.buildPromptBlock(project))
      this.scripts.set(project.id, buildInterviewScript(project))
      this.keywordEntries.push({ project: project.id, patterns: this.buildPatterns(project) })
    }
  }

  private buildPatterns(project: ProjectConcept): ProjectDetectionEntry['patterns'] {
    return buildDetectionPatterns({
      id: project.id,
      title: project.title,
      keywords: project.keywords
    })
  }

  private buildPromptBlock(project: ProjectConcept): string {
    const b = project.body
    const lines: string[] = [
      `PROJECT: ${project.title}`,
      `DESCRIPTION: ${project.description}`
    ]
    if (b.role) lines.push(`ROLE: ${b.role}`)
    if (b.duration) lines.push(`DURATION: ${b.duration}`)
    if (b.techStack.length > 0) lines.push(`TECH: ${b.techStack.join(', ')}`)
    lines.push('ARCHITECTURE:', ...b.architecture.map((x) => `- ${x}`))
    lines.push('FEATURES:', ...b.features.map((x) => `- ${x}`))
    lines.push('CHALLENGES:', ...b.challenges.map((x) => `- ${x}`))
    lines.push('ACCOMPLISHMENTS:', ...b.accomplishments.map((x) => `- ${x}`))
    return lines.join('\n')
  }

  private startWatching(): void {
    try {
      this.watcher = watch(this.jsonPath, () => {
        if (this.reloadTimer) clearTimeout(this.reloadTimer)
        this.reloadTimer = setTimeout(() => {
          this.load()
          for (const listener of this.listeners) listener()
        }, REFRESH_DEBOUNCE_MS)
      })
    } catch (err) {
      console.warn('[projects] fs.watch unavailable for projects.json:', err)
    }
  }

  onUpdate(listener: () => void): void {
    this.listeners.add(listener)
  }

  has(id: string): boolean {
    return this.index.has(id)
  }

  getIntroduction() {
    return this.bundle.introduction
  }

  getAllProjects(): ProjectConcept[] {
    return this.bundle.projects
  }

  getById(id: string): ProjectConcept | undefined {
    return this.index.get(id)
  }

  getPromptBlock(id: string): string | undefined {
    return this.promptBlocks.get(id)
  }

  getKeywordEntries(): ProjectKeywordEntry[] {
    return this.keywordEntries
  }

  detectProject(text: string): string | null {
    return scoreDetection(text, this.keywordEntries).id
  }

  listProjectsForPrompt(): string {
    if (this.bundle.projects.length === 0) {
      return 'project_a through project_f'
    }
    return this.bundle.projects
      .map((p) => `${p.id} (${p.title}${p.description ? ': ' + p.description : ''})`)
      .join(', ')
  }

  getBundleForRenderer(): ProjectListPayload {
    const cards: ProjectCardData[] = this.bundle.projects.map((p) => ({
      id: p.id,
      title: p.title,
      description: p.description,
      tags: p.tags,
      keywords: p.keywords,
      role: p.body.role,
      duration: p.body.duration,
      techStack: p.body.techStack,
      architecture: p.body.architecture,
      features: p.body.features,
      challenges: p.body.challenges,
      accomplishments: p.body.accomplishments,
      notes: this.promptBlocks.get(p.id) ?? '',
      script: this.scripts.get(p.id) ?? buildInterviewScript(p)
    }))
    return { introduction: this.bundle.introduction, projects: cards }
  }

  /** Writes one edit from the projects form into projects.json, keeping everything the form does not show. */
  save(change: ProjectsChange): void {
    const bundle = this.readForEdit()
    if ('introduction' in change) {
      const { name, title, summary, skills } = change.introduction
      bundle.introduction = { ...bundle.introduction, name: text(name), title: text(title), summary: text(summary), skills: list(skills) }
    } else if ('project' in change) {
      this.applyProject(bundle, change.project)
    } else {
      bundle.projects = bundle.projects.filter((p) => p.id !== change.deleteId)
    }

    // Renamed into place, so a crash or full disk cannot leave half a file.
    const temp = `${this.jsonPath}.tmp`
    writeFileSync(temp, JSON.stringify(bundle, null, 2), 'utf-8')
    renameSync(temp, this.jsonPath)
    // The old watcher may still point at the replaced file.
    this.watcher?.close()
    this.startWatching()
    this.load()
    for (const listener of this.listeners) listener()
  }

  /** The file as it is now: a hand edit may be newer than what is loaded. */
  private readForEdit(): ProjectBundle {
    if (!existsSync(this.jsonPath)) return { introduction: { name: '', title: '', summary: '', skills: [] }, projects: [] }
    let bundle: ProjectBundle | undefined
    try {
      bundle = JSON.parse(readFileSync(this.jsonPath, 'utf-8')) as ProjectBundle
    } catch { /* reported below */ }
    // Saving over a file with a typo in it would delete all projects.
    if (!bundle || !Array.isArray(bundle.projects) || !bundle.introduction) {
      throw new Error('projects.json contains a mistake, so nothing was saved. Open the file and correct it first.')
    }
    return bundle
  }

  private applyProject(bundle: ProjectBundle, input: Extract<ProjectsChange, { project: unknown }>['project']): void {
    const title = text(input.title)
    if (!title) throw new Error('The project needs a name.')
    const old = bundle.projects.find((p) => p.id === input.id)
    if (input.id && !old) throw new Error('This project no longer exists in projects.json.')
    const project: ProjectConcept = {
      ...old,
      id: old?.id ?? this.newId(title, bundle.projects),
      type: old?.type ?? 'Project',
      title,
      description: text(input.description),
      tags: list(input.tags),
      keywords: list(input.keywords),
      body: {
        ...old?.body,
        role: text(input.role),
        duration: text(input.duration),
        techStack: list(input.techStack),
        architecture: list(input.architecture),
        features: list(input.features),
        challenges: list(input.challenges),
        accomplishments: list(input.accomplishments)
      }
    }
    if (old) bundle.projects[bundle.projects.indexOf(old)] = project
    else bundle.projects.push(project)
  }

  private newId(title: string, projects: ProjectConcept[]): string {
    const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project'
    let id = base
    for (let n = 2; projects.some((p) => p.id === id); n++) id = `${base}-${n}`
    return id
  }

  getProjectsJsonPath(): string {
    return this.jsonPath
  }

  destroy(): void {
    this.watcher?.close()
    this.watcher = null
    this.listeners.clear()
  }
}
