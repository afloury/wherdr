export interface Owner {
  id: string
  generation: string
  pid: number
  start: string
  program: 'omp' | 'claude' | 'codex'
  session: string
  agent: string
  parent?: string
  terminal?: string // the one wherdr started it in, which ends with it
  shell?: string // the one it was started from by hand
  resumes?: true // takes up a conversation, whose id is `session` when it is known (else the owner's own id)
  task?: string
  run?: string
}

export interface RootPane {
  pane: string
  terminal: string
  tab: string
  revision: number
}

export interface Checkout {
  id: string
  owner: string
  repo: string
  path: string
  branch: string
  identity: string
  workspace?: string
  rootPane?: RootPane
}

// One session as its machine's journal shows it.
export interface Observation {
  owner: Owner
  trees: Checkout[]
  alive: boolean
  ended: boolean
  tempsDone: boolean
  unreadable?: true // one of its checkout records is not valid: nothing of this session may go
}
