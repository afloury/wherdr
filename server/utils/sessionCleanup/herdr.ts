// The create response names Herdr's default pane. Re-identify it rather
// than inferring an idle workspace from the pane count or the shell name.
// Run on the checkout host, before activity checks and again at removal.
export const workspaceCheck = String.raw`(repo, path, branch, id, root) => {
  const run = (file, ...args) => execFileSync(file, args, { encoding: 'utf8', timeout: 5000 })
  const herdr = (...args) => JSON.parse(run('herdr', ...args)).result
  const list = herdr('worktree', 'list', '--cwd', repo)
  if (list?.type !== 'worktree_list' || list.source?.repo_root !== repo || !Array.isArray(list.worktrees)) return
  const matches = list.worktrees.filter(w => w.path === path || w.open_workspace_id === id)
  const w = matches[0]
  if (matches.length !== 1 || w.path !== path || !branch || w.branch !== branch ||
      w.is_linked_worktree !== true || w.is_prunable !== false || w.is_bare !== false || w.is_detached !== false) return
  if (w.open_workspace_id == null) {
    // Closing the last pane forgets the workspace, not its Git checkout.
    // A failed lookup alone is not evidence that the workspace is gone.
    const spaces = herdr('workspace', 'list')
    if (spaces?.type === 'workspace_list' && Array.isArray(spaces.workspaces) &&
        spaces.workspaces.every(s => s.workspace_id && s.workspace_id !== id && s.worktree?.checkout_path !== path)) return 'closed'
    return
  }
  if (w.open_workspace_id !== id || !root) return
  const panes = herdr('pane', 'list', '--workspace', id)
  if (panes?.type !== 'pane_list' || !Array.isArray(panes.panes) || panes.panes.length !== 1) return
  const p = panes.panes[0]
  // The initial prompt can advance revision 0 to 1 after create returns.
  if (p.workspace_id !== id || p.pane_id !== root.pane || p.terminal_id !== root.terminal ||
      p.tab_id !== root.tab || p.focused !== false || p.agent_status !== 'unknown' ||
      p.cwd !== path || p.foreground_cwd !== path ||
      !(p.revision === root.revision || (root.revision === 0 && p.revision === 1))) return
  const info = herdr('pane', 'process-info', '--pane', p.pane_id)
  const proc = info?.process_info, pid = proc?.shell_pid
  if (info?.type !== 'pane_process_info' || proc?.pane_id !== p.pane_id || !Number.isSafeInteger(pid) || pid <= 1 ||
      proc.foreground_process_group_id !== pid || !Array.isArray(proc.foreground_processes) || proc.foreground_processes.length !== 1) return
  const shell = proc.foreground_processes[0]
  if (shell.pid !== pid || shell.cwd !== path || !/^(?:ba|da|z|fi|k)?sh$/.test(shell.name) ||
      !Array.isArray(shell.argv) || !shell.argv.length || shell.argv.slice(1).some(arg => !['-l','--login','-i'].includes(arg))) return
  // Background jobs can outlive a prompt, including after changing folder.
  const processes = run('ps', '-A', '-o', 'pid=,ppid=').trim().split('\n').map(line => line.trim().split(/\s+/).map(Number))
  if (!processes.some(([p]) => p === pid) || processes.some(pair => pair.length !== 2 || !pair.every(Number.isSafeInteger) || pair[1] === pid)) return
  return String(pid)
}`

export const PROBE_WORKSPACE = String.raw`node - "$@" <<'NODE'
const { execFileSync } = require('node:child_process')
const [repo, path, branch, id, pane] = process.argv.slice(2)
const state = (${workspaceCheck})(repo, path, branch, id, JSON.parse(pane))
if (!state) process.exit(4)
console.log(state)
NODE`
