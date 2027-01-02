import { posix } from 'node:path'
import type { CleanupItem } from '../../../shared/sessionCleanup'
import type { CleanupContext } from './context'
import type { Checkout } from './records'
import { CHECKOUT_FILES } from './checkoutFiles'
import { PROBE_WORKSPACE } from './herdr'
import { processRefusal } from './process'

const sha = /^[0-9a-f]{40}$/
const inspected = /^([0-9a-f]{40}) [0-9a-f]{64}$/
const unknown = 'Could not check this checkout'

// Pin gh to the same origin as Git, not gh's default (often an upstream
// fork), then read the pull requests a fork's branch may have in the repository
// it comes from. Other providers and unrecognised URLs give no proof of closed PRs.
const REMOTE = String.raw`export GIT_TERMINAL_PROMPT=0 GH_PROMPT_DISABLED=1
cd "$1" || exit 1
shift
url=$(git remote get-url origin) || exit 1
project=$(printf '%s' "$url" | perl -ne 'm{\A(?:https://github\.com/|git\@github\.com:|ssh://git\@github\.com/)([\w.-]+/[\w.-]+?)(?:\.git)?/?\z}i or exit 1; print $1') || exit 1
[ -n "$project" ] || exit 1
printf '%s\n' "$project"
if [ "$#" -gt 0 ]; then git ls-remote --heads origin "$@" || exit 1; fi
from=$(gh api --hostname github.com "repos/$project" --jq '[.parent.full_name, .source.full_name] | map(select(. != null)) | unique | .[]') || exit 1
for p in "$project" $from; do
  gh pr list --repo "github.com/$p" --state open --limit 501 --json headRefName,headRefOid || exit 1
done`

// Never fetch or trust stale tracking refs. Only protected branches count for
// ancestry; a topic branch must match exactly. Squash merges need the PR head.
const PROOF = String.raw`export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GH_PROMPT_DISABLED=1
repo=$1 oid=$2 project=$3
shift 3
incomplete=no
for tip do
  git -C "$repo" merge-base --is-ancestor "$oid" "$tip" 2>/dev/null && { echo contained; exit 0; }
  [ $? = 1 ] || incomplete=yes
done
[ "$incomplete" = no ] || printf 'incomplete '
gh api --hostname github.com "repos/$project/commits/$oid/pulls?per_page=100" --jq '[.[] | select(.merged_at != null and .state == "closed") | .head.sha]'`

// Nothing at this path, not even a broken link. An unreadable parent is no proof.
const GONE = String.raw`exec node -e '
if (!require("node:fs").lstatSync(process.argv[1], {throwIfNoEntry:false})) console.log("gone")' -- "$1"`

async function proof(ctx: CleanupContext, tree: Checkout, oid: string, branches: string[], previous?: string) {
  const protectedRefs = branches.map(b => `refs/heads/${b}`)
  const refs = new Set(protectedRefs)
  const current = `refs/heads/${tree.branch}`
  if (tree.branch) refs.add(current)
  const r = await ctx.exec(REMOTE, [tree.repo, ...refs], 30)
  const at = r.out.indexOf('[')
  if (r.code !== 0 || r.err || at < 0) throw Error()
  const [project, ...lines] = r.out.slice(0, at).trimEnd().split('\n')
  if (!project || !/^[\w.-]+\/[\w.-]+$/.test(project)) throw Error()
  if (previous && project !== previous) return { reason: 'The remote changed' }
  const lists: unknown[] = r.out.slice(at).trim().split('\n').map(line => JSON.parse(line))
  if (!lists.every(list => Array.isArray(list) && list.length <= 500)) throw Error()
  const open = lists.flat() as { headRefName: string, headRefOid: string }[]
  if (open.some(p => typeof p?.headRefName !== 'string' || !p.headRefName || !sha.test(p.headRefOid))) throw Error()
  if (open.some(p => p.headRefOid === oid || p.headRefName === tree.branch)) return { reason: 'Open pull request' }
  const tips: string[] = []
  let pushed = false
  for (const line of lines) {
    const [tip, ref] = line.split('\t')
    if (!tip || !sha.test(tip) || !ref || !refs.delete(ref)) throw Error()
    if (ref === current && tip === oid) pushed = true
    if (protectedRefs.includes(ref)) tips.push(tip)
  }
  if (pushed) return { project }
  const result = await ctx.exec(PROOF, [tree.repo, oid, project, ...tips], 20)
  if (result.code !== 0 || result.err) return { reason: 'Could not check the merge' }
  if (result.out.trim() === 'contained') return { project }
  const heads = JSON.parse(result.out.replace(/^incomplete /, ''))
  if (!Array.isArray(heads) || heads.some(h => !sha.test(h))) return { reason: 'Could not check the merge' }
  if (heads.includes(oid)) return { project }
  if (result.out.startsWith('incomplete ')) return { reason: 'Could not check the merge' }
  return { reason: 'Commit not found on its branch, a protected branch or a merged pull request' }
}

export async function removeCheckout(ctx: CleanupContext, tree: Checkout, branches: string[]): Promise<CleanupItem> {
  const { path, repo, branch, identity, workspace } = tree
  const name = `${posix.basename(repo)}/${posix.basename(path)}`
  const keep = (reason: string): CleanupItem => ({ kind: 'checkout', name, status: 'kept', reason })
  const pane = JSON.stringify(tree.rootPane ?? null)
  let state = ''
  const activity = async () => {
    if (workspace) {
      const check = await ctx.exec(PROBE_WORKSPACE, [repo, path, branch, workspace, pane])
      if (check.code !== 0 || check.err || !/^(closed|[1-9]\d*)$/.test(check.out) || (state && state !== check.out))
        return 'Herdr workspace changed or is in use'
      state = check.out
    }
    const root = tree.rootPane && state !== 'closed' && workspace ? { ...tree.rootPane, pid: Number(state) } : undefined
    return await ctx.inUse(path, workspace, root) || await processRefusal(ctx, path, root?.pid)
  }
  const files = (seen = '') => ctx.exec(CHECKOUT_FILES, [
    repo, path, branch ? `refs/heads/${branch}` : '*', identity, workspace ?? '', seen, `${tree.owner}:${tree.id}`,
    pane, state, ...ctx.rebuildable ?? [],
  ], 600)
  try {
    if (!path.startsWith('/') || !repo.startsWith('/') || path === repo || !/^\d+:\d+:\d+:\d+$/.test(identity) || workspace === '') return keep(unknown)
    if (!await ctx.canApply()) return keep('Cleanup no longer authorised')
    const gone = await ctx.exec(GONE, [path])
    if (gone.code !== 0 || gone.err) return keep(unknown)
    if (gone.out.trim() === 'gone') return { kind: 'checkout', name, status: 'cleared', reason: 'Checkout already removed' }
    const busy = await activity()
    if (busy) return keep(busy)
    const initial = await files()
    const oid = inspected.exec(initial.out)?.[1]
    if (initial.code !== 0 || initial.err || !oid) return keep(initial.code === 3 && initial.out ? initial.out : unknown)
    const live = await proof(ctx, tree, oid, branches)
    if (live.reason) return keep(live.reason)
    if (!await ctx.canApply()) return keep('Cleanup no longer authorised')
    const fresh = await proof(ctx, tree, oid, branches, live.project)
    const changed = fresh.reason || await activity()
    if (changed) return keep(changed)
    if (!await ctx.canApply()) return keep('Cleanup no longer authorised')
    const final = await files(initial.out)
    if (final.code !== 0 || final.out !== initial.out) return keep(final.code === 3 && final.out ? final.out : unknown)
    return { kind: 'checkout', name, status: 'cleared', reason: 'Checkout removed, branch kept' }
  } catch {
    return keep(unknown)
  }
}
