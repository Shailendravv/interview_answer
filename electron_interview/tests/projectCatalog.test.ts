import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const paths = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({ app: { getPath: () => paths.userData, isPackaged: true } }))
import { ProjectCatalogService } from '../src/main/docs/ProjectCatalogService'

const EMPTY = { title: '', description: '', role: '', duration: '', techStack: [], keywords: [], tags: [], architecture: [], features: [], challenges: [], accomplishments: [] }

describe('saving from the projects form', () => {
  let file: string
  let catalog: ProjectCatalogService
  const read = (): { introduction: Record<string, unknown>; projects: Record<string, unknown>[] } => JSON.parse(readFileSync(file, 'utf8'))

  beforeEach(() => {
    paths.userData = mkdtempSync(join(tmpdir(), 'projects-'))
    file = join(paths.userData, 'projects.json')
    vi.stubGlobal('process', Object.assign(Object.create(process), { resourcesPath: paths.userData }))
    writeFileSync(file, JSON.stringify({
      introduction: { name: 'Ada', title: '', summary: '', skills: [], extra: 1 },
      projects: [{ ...EMPTY, id: 'shop', type: 'Client work', title: 'Shop', note: 'mine', body: { ...EMPTY, own: true } }]
    }))
    catalog = new ProjectCatalogService()
  })
  afterEach(() => {
    catalog.destroy()
    vi.unstubAllGlobals()
    rmSync(paths.userData, { recursive: true })
  })

  it('adds a project the app can use at once', () => {
    const updated = vi.fn()
    catalog.onUpdate(updated)
    catalog.save({ project: { ...EMPTY, title: ' Shop ', role: 'Lead', features: ['Search ', ' ', 'Cart'], keywords: ['checkout-flow'] } })
    expect(updated).toHaveBeenCalled()
    expect(catalog.getPromptBlock('shop-2')).toContain('- Search\n- Cart')
    expect(catalog.detectProject('How does the checkout-flow work?')).toBe('shop-2')
    expect(read().projects).toHaveLength(2)
  })

  it('changes a project without losing its id or fields the form does not show', () => {
    catalog.save({ project: { ...EMPTY, id: 'shop', title: 'Web shop' } })
    expect(read().projects[0]).toMatchObject({ id: 'shop', type: 'Client work', title: 'Web shop', note: 'mine', body: { own: true } })
    catalog.save({ introduction: { name: 'Ada L.', title: 'Dev', summary: 'Ten years', skills: ['Go'] } })
    expect(read().introduction).toEqual({ name: 'Ada L.', title: 'Dev', summary: 'Ten years', skills: ['Go'], extra: 1 })
  })

  it('deletes a project', () => {
    catalog.save({ deleteId: 'shop' })
    expect(read().projects).toEqual([])
    expect(catalog.has('shop')).toBe(false)
  })

  it('never overwrites a file it cannot read', () => {
    writeFileSync(file, '{ "projects": [ oops')
    expect(() => catalog.save({ project: { ...EMPTY, title: 'New' } })).toThrow('nothing was saved')
    expect(readFileSync(file, 'utf8')).toBe('{ "projects": [ oops')
    expect(existsSync(`${file}.tmp`)).toBe(false)
  })
})
