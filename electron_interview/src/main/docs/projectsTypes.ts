import type { InterviewScript } from '../../shared/interviewScript'

export interface Introduction {
  name: string
  title: string
  summary: string
  skills: string[]
}

export interface ProjectBody {
  role: string
  duration: string
  techStack: string[]
  architecture: string[]
  features: string[]
  challenges: string[]
  accomplishments: string[]
}

export interface ProjectConcept {
  id: string
  type: string
  title: string
  description: string
  tags: string[]
  keywords: string[]
  body: ProjectBody
}

export interface ProjectBundle {
  introduction: Introduction
  projects: ProjectConcept[]
}

export interface ProjectCardData {
  id: string
  title: string
  description: string
  tags: string[]
  keywords: string[]
  role: string
  duration: string
  techStack: string[]
  architecture: string[]
  features: string[]
  challenges: string[]
  accomplishments: string[]
  notes: string
  script: InterviewScript
}

export interface ProjectListPayload {
  introduction: Introduction
  projects: ProjectCardData[]
}
