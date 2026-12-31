export interface IntroductionInput {
  name: string
  title: string
  summary: string
  skills: string[]
}

export interface ProjectInput {
  /** Missing for a new project. */
  id?: string
  title: string
  description: string
  role: string
  duration: string
  techStack: string[]
  keywords: string[]
  tags: string[]
  architecture: string[]
  features: string[]
  challenges: string[]
  accomplishments: string[]
}

/** One edit from the projects form (renderer → main). */
export type ProjectsChange = { introduction: IntroductionInput } | { project: ProjectInput } | { deleteId: string }
