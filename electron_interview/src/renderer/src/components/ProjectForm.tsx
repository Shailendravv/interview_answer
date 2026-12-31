import { useState } from "react";
import type { ProjectsChange } from "../../../shared/projectsChange";
import type { ProjectCardData, ProjectListPayload } from "./ProjectsView";

interface Field {
  key: string;
  label: string;
  hint?: string;
  /** Rows of a multi-line field. */
  rows?: number;
  /** One entry per line. */
  list?: boolean;
}

const INTRODUCTION_FIELDS: Field[] = [
  { key: "name", label: "Your name" },
  { key: "title", label: "Job title" },
  { key: "summary", label: "About you", hint: "Used in every answer: experience, main skills, what you do now.", rows: 5 },
  { key: "skills", label: "Skills", rows: 4, list: true },
];

const PROJECT_FIELDS: Field[] = [
  { key: "title", label: "Project name (required)" },
  { key: "description", label: "Short description", hint: "One or two sentences on what the project does.", rows: 2 },
  { key: "role", label: "Your role" },
  { key: "duration", label: "Duration" },
  { key: "techStack", label: "Technologies", rows: 4, list: true },
  { key: "architecture", label: "How it works", hint: "The steps in order, from input to result.", rows: 4, list: true },
  { key: "features", label: "Features", rows: 4, list: true },
  { key: "challenges", label: "Challenges", rows: 3, list: true },
  { key: "accomplishments", label: "Accomplishments", rows: 3, list: true },
  { key: "keywords", label: "Keywords", hint: "Words an interviewer may use when asking about this project.", rows: 3, list: true },
  { key: "tags", label: "Tags", rows: 2, list: true },
];

/** What is typed so far; App keeps it, so switching to the chat does not lose it. */
export interface ProjectDraft {
  kind: "introduction" | "project";
  id?: string;
  values: Record<string, string>;
}

function startDraft(kind: ProjectDraft["kind"], source: object, id?: string): ProjectDraft {
  const fields = kind === "project" ? PROJECT_FIELDS : INTRODUCTION_FIELDS;
  const record = source as Record<string, string | string[] | undefined>;
  const values = fields.map(({ key }) => {
    const value = record[key] ?? "";
    return [key, Array.isArray(value) ? value.map((item) => item.replace(/\s*\n\s*/g, " ")).join("\n") : value];
  });
  return { kind, id, values: Object.fromEntries(values) };
}

export const introductionDraft = (intro: ProjectListPayload["introduction"]): ProjectDraft => startDraft("introduction", intro);
export const projectDraft = (project?: ProjectCardData): ProjectDraft => startDraft("project", project ?? {}, project?.id);

interface ProjectFormProps {
  draft: ProjectDraft;
  onChange: (draft: ProjectDraft) => void;
  /** Resolves to an error message, or null when saved. */
  onSave: (change: ProjectsChange) => Promise<string | null>;
  onClose: () => void;
}

export function ProjectForm({ draft, onChange, onSave, onClose }: ProjectFormProps): JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // A second click in the page: a native dialog would show up in a screen share.
  const [confirmDelete, setConfirmDelete] = useState(false);
  const isProject = draft.kind === "project";
  const fields = isProject ? PROJECT_FIELDS : INTRODUCTION_FIELDS;

  const save = async (change: ProjectsChange): Promise<void> => {
    setSaving(true);
    const message = await onSave(change);
    setSaving(false);
    if (message) setError(message);
    else onClose();
  };

  const handleSubmit = (e: React.FormEvent): void => {
    e.preventDefault();
    const values = Object.fromEntries(
      fields.map(({ key, list }) => [key, list ? draft.values[key].split("\n") : draft.values[key]]),
    );
    void save((isProject ? { project: { ...values, id: draft.id } } : { introduction: values }) as unknown as ProjectsChange);
  };

  const inputClass =
    "w-full mt-1 bg-white/10 border border-white/20 rounded-lg p-2 text-xs text-gray-100 focus:outline-none focus:border-emerald-500";

  return (
    <form
      onSubmit={handleSubmit}
      className="flex-1 min-h-0 overflow-y-auto rounded-2xl bg-white/5 backdrop-blur-md border border-white/15 p-4"
    >
      <h2 className="text-lg font-bold text-emerald-400 mb-3">
        {!isProject ? "About me" : draft.id ? "Edit project" : "New project"}
      </h2>
      {fields.map(({ key, label, hint, rows, list }) => {
        const props = {
          value: draft.values[key],
          onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
            onChange({ ...draft, values: { ...draft.values, [key]: e.target.value } }),
          className: inputClass,
        };
        return (
          <label key={key} className="block text-xs text-gray-200 mb-3">
            <span className="font-medium">{label}</span>
            {(hint || list) && (
              <span className="text-gray-200"> {[hint, list && "One per line."].filter(Boolean).join(" ")}</span>
            )}
            {rows ? <textarea rows={rows} {...props} /> : <input type="text" {...props} />}
          </label>
        );
      })}

      {error && (
        <p role="alert" className="text-xs text-red-300 mb-3">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={saving || (isProject && !draft.values.title.trim())}
          className="px-4 py-1.5 text-xs font-medium bg-emerald-600/30 hover:bg-emerald-500/50 disabled:bg-white/5 disabled:text-gray-500 rounded-lg transition-colors"
        >
          Save
        </button>
        <button
          type="button"
          onClick={onClose}
          className="px-4 py-1.5 text-xs bg-white/10 hover:bg-white/20 rounded-lg transition-colors border border-white/15"
        >
          Cancel
        </button>
        {draft.id && (
          <button
            type="button"
            disabled={saving}
            onClick={() => (confirmDelete ? void save({ deleteId: draft.id! }) : setConfirmDelete(true))}
            className="ml-auto px-4 py-1.5 text-xs bg-red-600/20 hover:bg-red-500/40 text-red-300 rounded-lg transition-colors border border-red-500/30"
          >
            {confirmDelete ? "Click again to delete" : "Delete project"}
          </button>
        )}
      </div>
    </form>
  );
}
