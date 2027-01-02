// The memory that coordinators and their tasks' agents take on one machine
// (pure): the look (the peaks script and a few line letters more), its parser,
// whose each process is, the total and the list behind it. server/utils/pmUsage.ts runs it.
import { PEAK_SCRIPT } from './peaks'
import { MARK, groupTargets, type Proc } from './procs'
import { TMP_DIR } from './run'

// PEAK_SCRIPT, then per `p<pid>`: `P<ppid>`, `g<pgid>`, `c<command>`, what it
// inherited from its terminal, `i<HC_TERMINAL_ID>` and `s<HC_SESSION>`, and from
// a task's agent, `e<CLAUDE_CODE_TMPDIR>` (procs.ts; nothing else of an
// environment), and `m<its share in KB>`, shared pages split between those that
// hold them (Linux: Pss, missing for another user's process; macOS: top's MEM,
// as Activity Monitor). No `r` nor `n` line is added: parsePeaks reads the same
// from both.
export const USAGE_SCRIPT = `${PEAK_SCRIPT}
ps -A -o pid=,ppid=,pgid=,comm= | awk '{c=$4; for(i=5;i<=NF;i++) c=c" "$i; print "p"$1; print "P"$2; print "g"$3; print "c"c}'
if [ "$(uname -s)" = Darwin ]; then
  top -l 1 -stats pid,mem 2>/dev/null | awk '$1=="PID" {on=1; next} on && $1+0 > 0 {v=$2; sub(/[+-]$/,"",v); u=substr(v,length(v)); k=v+0; if (u=="G") k*=1048576; else if (u=="M") k*=1024; else if (u=="B") k/=1024; print "p"($1+0); printf "m%d\\n", k}'
  ps -A -wwE -o pid=,command= 2>/dev/null | awk '{i=""; s=""; e=""; for(f=2;f<=NF;f++) {v=$f; if (sub(/^HC_TERMINAL_ID=/,"",v)) i=v; else if (sub(/^HC_SESSION=/,"",v)) s=v; else if (sub(/^${MARK}/,"",v)) e=v}; if ((i!="" && s!="") || e!="") print "p"$1; if (i!="" && s!="") {print "i"i; print "s"s}; if (e!="") print "e"e}'
else
  grep -s -H '^Pss:' /proc/[0-9]*/smaps_rollup | awk -F: '{split($1,a,"/"); print "p"a[3]; print "m"($3+0)}'
  grep -s -a -z -H -E '^(HC_TERMINAL_ID=|HC_SESSION=|${MARK})' /proc/[0-9]*/environ | tr '\\n\\0' ' \\n' | awk 'match($0,/^\\/proc\\/[0-9]+\\/environ:(HC_TERMINAL_ID=|HC_SESSION=|${MARK})/) {h=substr($0,1,RLENGTH); split(h,a,"/"); print "p"a[3]; print (h ~ /ID=$/ ? "i" : h ~ /SESSION=$/ ? "s" : "e") substr($0,RLENGTH+1)}'
fi
exit 0`

// term, session: the terminal it was started in, and that terminal's herdr-core session.
export interface LookProc extends Proc { kb: number, term?: string, session?: string }

export function parseLook(text: string): LookProc[] {
  const out = new Map<number, LookProc & { share?: number }>()
  let cur: (LookProc & { share?: number }) | undefined
  for (const line of text.split('\n')) {
    const k = line[0], v = line.slice(1).trim()
    if (k === 'p') {
      const pid = Number(v)
      cur = out.get(pid) ?? { pid, ppid: -1, pgid: 0, age: 0, comm: '', kb: 0 }
      out.set(pid, cur)
    }
    else if (!cur) continue
    else if (k === 'r') cur.kb = Number(v) || 0
    else if (k === 'm') cur.share = Number(v) || 0
    else if (k === 'n') cur.cwd = v.replace(/ \(deleted\)$/, '')
    else if (k === 'P') cur.ppid = Number(v)
    else if (k === 'g') cur.pgid = Number(v)
    else if (k === 'e') cur.tmp = v
    else if (k === 'c') cur.comm = v
    else if (k === 'i') cur.term = v
    else if (k === 's') cur.session = v
  }
  // Without a parent: gone before the second ps.
  return [...out.values()].filter(p => p.pid > 1 && p.ppid >= 0).map(({ share, ...p }) => ({ ...p, kb: share ?? p.kb }))
}

const under = (dir: string | undefined, root: string) => !!dir && !!root && (dir === root || dir.startsWith(`${root.replace(/\/+$/, '')}/`))

// What agents of these worktrees' tasks started, by pid: its worktree's index.
// Known by their mark, never by a folder alone, where the user's own shells and
// agents may work; one with no mark (macOS hides its own binaries') goes with
// the marked process it is under or in the group of.
function marked(procs: LookProc[], worktrees: string[]) {
  const tree = new Map(worktrees.map((w, i) => [`${w.replace(/\/+$/, '')}/${TMP_DIR}`, i]))
  const out = new Map(procs.flatMap((p) => { const i = tree.get(p.tmp ?? ''); return i === undefined ? [] : [[p.pid, i] as const] }))
  const plain = new Set(procs.filter(p => !p.tmp).map(p => p.pid))
  // The top ones only: the rest is under them.
  for (const p of procs.filter(x => out.has(x.pid) && !out.has(x.ppid))) {
    for (const pid of groupTargets(procs, p.pid)) if (plain.has(pid) && !out.has(pid)) out.set(pid, out.get(p.pid)!)
  }
  return out
}

// An agent's terminal: its first process, its id on its machine, and the folder it works in.
export interface LookAgent { pid: number, term: string, folder: string }

// Each process once, by the first rule that takes it:
// 1. under an agent's terminal or in its process groups: that agent's;
// 2. started there but detached since (its marks; ids are unique in one session
//    only): the agent's while it works in its folder, else `apart`;
// 3. started by an agent of a task and working in its worktree: `left` there.
// Any other is nobody's.
export function attribute(procs: LookProc[], agents: LookAgent[], worktrees: string[]) {
  const owner = new Map<number, number>(), tasks = marked(procs, worktrees)
  agents.forEach((a, i) => { for (const pid of groupTargets(procs, a.pid)) if (!owner.has(pid)) owner.set(pid, i) })
  const session = new Map(procs.map(p => [p.pid, p.session]))
  const mine: LookProc[][] = agents.map(() => []), left: LookProc[][] = worktrees.map(() => [])
  const apart: { agent: number, proc: LookProc }[] = []
  for (const p of procs) {
    const own = owner.get(p.pid)
    const from = own ?? (p.term && p.session ? agents.findIndex(a => a.term === p.term && session.get(a.pid) === p.session) : -1)
    if (from >= 0) {
      if (own !== undefined || under(p.cwd, agents[from]!.folder)) mine[from]!.push(p)
      else apart.push({ agent: from, proc: p })
      continue
    }
    const w = tasks.get(p.pid)
    if (w !== undefined && under(p.cwd, worktrees[w]!)) left[w]!.push(p)
  }
  return { mine, left, apart }
}

// One agent, or (no role) what a task left running. No task: the coordinator.
// mb missing: its machine was not read for a while; offline: it cannot be reached,
// seen: when it was last read.
export interface UsageLine { task?: string, title?: string, role?: 'worker' | 'reviewer', machine: string, mb?: number, offline?: true, seen?: number }

// A coordinator's figure. mb missing: nothing can be read now. offline: the
// machines left out of it, by name.
export interface UsageTotal { mb?: number, offline?: string[], stale?: true }

export function usageTotal(lines: UsageLine[]): UsageTotal | undefined {
  if (!lines.length) return undefined
  const read = lines.flatMap(l => l.mb ?? []), offline = [...new Set(lines.filter(l => l.offline).map(l => l.machine))]
  return { ...(read.length ? { mb: read.reduce((s, x) => s + x, 0) } : {}), ...(offline.length ? { offline } : read.length && read.length < lines.length ? { stale: true } : {}) }
}

// GET /api/pm/usage?project=: the list behind that figure. apart: started by one
// of these agents, now running on its own elsewhere, outside the total.
export interface UsageApart { name: string, machine: string, mb: number }
export interface UsageDetail { total?: UsageTotal, lines: UsageLine[], apart: UsageApart[] }

const RANK = { worker: 0, reviewer: 1 }
// The coordinator, then the tasks by id: worker, reviewer, what they left running.
export const byLine = (a: UsageLine, b: UsageLine) =>
  Number(!!a.task) - Number(!!b.task) || (a.task ?? '').localeCompare(b.task ?? '', 'en', { numeric: true })
  || (a.role ? RANK[a.role] : 2) - (b.role ? RANK[b.role] : 2)
