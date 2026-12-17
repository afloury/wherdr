// wherdr's key words, explained in one line where a new user first meets each
// one (KeyWord.vue): the setup window, the New sheet's Project / Workspace
// forms, Alfred's start, the board. The single source: docs/quick-start.md and
// docs/project-management.md#getting-started repeat these lines.
export const KEY_WORDS = {
  alfred: { label: 'Alfred', text: 'Your wherdr assistant: sets things up, answers questions.' },
  project: { label: 'Project', text: 'One repository, with its own coordinator.' },
  workspace: { label: 'Workspace', text: 'One coordinator for several linked repositories.' },
  task: { label: 'Task', text: 'A piece of work an agent does in its own branch.' },
  session: { label: 'Session', text: 'One run of an agent in its terminal; a restart begins a new one.' },
} as const
export type KeyWordId = keyof typeof KEY_WORDS

// When to pick which, under the Project / Workspace choice.
export const WORKSPACE_OR_PROJECTS = 'Repositories that depend on each other (a frontend and its APIs): a workspace. Unrelated ones (an app, its website, its docs): separate projects.'

// What Alfred may touch, beside its agent and model (AlfredAbout.vue).
export const ALFRED_ACCESS = 'Reads the docs and your settings; changes things only after your yes.'
