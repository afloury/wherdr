// The memory that coordinators and their tasks' agents take on one machine
// (pure): the look (the peaks script and a few line letters more), its parser,
// whose each process is, and the total. server/utils/pmUsage.ts runs it.
import { PEAK_SCRIPT } from './peaks'
import { MARK, groupTargets, type Proc } from './procs'
import { TMP_DIR } from './run'

// PEAK_SCRIPT, then per `p<pid>`: `P<ppid>`, `g<pgid>`, `e<its CLAUDE_CODE_TMPDIR>`
// (the mark of a task's agent, procs.ts) and `m<its share in KB>`, shared pages
// split between those that hold them (Linux: Pss, missing for another user's
// process; macOS: top's MEM, as Activity Monitor). No `r` nor `n` line is
// added: parsePeaks reads the same from both.
export const USAGE_SCRIPT = `${PEAK_SCRIPT}
ps -A -o pid=,ppid=,pgid= | awk '{print "p"$1; print "P"$2; print "g"$3}'
if [ "$(uname -s)" = Darwin ]; then
  top -l 1 -stats pid,mem 2>/dev/null | awk '$1=="PID" {on=1; next} on && $1+0 > 0 {v=$2; sub(/[+-]$/,"",v); u=substr(v,length(v)); k=v+0; if (u=="G") k*=1048576; else if (u=="M") k*=1024; else if (u=="B") k/=1024; print "p"($1+0); printf "m%d\\n", k}'
  ps -A -wwE -o pid=,command= 2>/dev/null | awk '{v=""; for(i=2;i<=NF;i++) if (index($i,"${MARK}")==1) v=substr($i,${MARK.length + 1}); if (v!="") {print "p"$1; print "e"v}}'
else
  grep -s -H '^Pss:' /proc/[0-9]*/smaps_rollup | awk -F: '{split($1,a,"/"); print "p"a[3]; print "m"($3+0)}'
  grep -s -a -z -o -m1 '^${MARK}.*' /proc/[0-9]*/environ | tr '\\0' '\\n' | awk '{f=$0; sub(":.*","",f); gsub("[^0-9]","",f); print "p"f; print "e"substr($0, index($0,"=")+1)}'
fi
exit 0`

export interface LookProc extends Proc { kb: number }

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

// Each process once: under an agent's terminal (roots: their first process) or
// in its process groups, it is that agent's; else, started by an agent of a task
// and working in its worktree, it is `left` there. Any other is nobody's.
export function attribute(procs: LookProc[], roots: number[], worktrees: string[]) {
  const owner = new Map<number, number>(), from = marked(procs, worktrees)
  roots.forEach((root, i) => { for (const pid of groupTargets(procs, root)) if (!owner.has(pid)) owner.set(pid, i) })
  const mine: LookProc[][] = roots.map(() => []), left: LookProc[][] = worktrees.map(() => [])
  for (const p of procs) {
    const i = owner.get(p.pid)
    if (i !== undefined) {
      mine[i]!.push(p)
      continue
    }
    const w = from.get(p.pid)
    if (w !== undefined && under(p.cwd, worktrees[w]!)) left[w]!.push(p)
  }
  return { mine, left }
}

// One agent, or (no role) what a task left running. No task: the coordinator.
// mb missing: its machine was not read for a while; offline: it cannot be reached.
export interface UsageLine { task?: string, role?: 'worker' | 'reviewer', machine: string, mb?: number, offline?: true }

// A coordinator's figure. mb missing: nothing can be read now. offline: the
// machines left out of it, by name.
export interface UsageTotal { mb?: number, offline?: string[], stale?: true }

export function usageTotal(lines: UsageLine[]): UsageTotal | undefined {
  if (!lines.length) return undefined
  const read = lines.flatMap(l => l.mb ?? []), offline = [...new Set(lines.filter(l => l.offline).map(l => l.machine))]
  return { ...(read.length ? { mb: read.reduce((s, x) => s + x, 0) } : {}), ...(offline.length ? { offline } : read.length && read.length < lines.length ? { stale: true } : {}) }
}
