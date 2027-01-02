import { claudeReporter, ompReporter } from './subagentReporters'
import { subagentsEnabled } from './subagentsEnabled'
import { shq } from './fsx'

// Sent with terminal.run, including on remote machines. The shell becomes the
// agent via exec, so the directory belongs to this PID and process start only.
// A failed setup must leave the original argv intact (including resume's $1).
// prefix is the entire shell-quoted command, including a named wrapper's fixed arguments.
export function withSubagentReporter(program: string, prefix: string) {
  if ((program !== 'omp' && program !== 'claude') || !subagentsEnabled()) return `exec ${prefix}`
  const omp = program === 'omp'
  const files = omp ? `printf %s ${shq(ompReporter)} > "$d/reporter.mjs"` : `mkdir "$d/.claude-plugin" "$d/hooks" &&
    printf %s '{"name":"wherdr-subagents","version":"1.0.0"}' > "$d/.claude-plugin/plugin.json" &&
    printf %s '{"modules":["./register.js"]}' > "$d/hooks/hooks.json" &&
    printf %s ${shq(claudeReporter)} > "$d/hooks/register.js"`
  return `_whr=; if d=$(umask 077; base="$HOME/.cache/wherdr/agents"; mkdir -p "$base" && mktemp -d "$base/$$.XXXXXXXX") 2>/dev/null &&
  { LC_ALL=C ps -p $$ -o lstart= > "$d/owner" && ${files}; } 2>/dev/null; then
  ${omp ? 'export WHERDR_SUBAGENT_DIR="$d"; _whr="--extension=$d/reporter.mjs"' : '_whr="--plugin-dir=$d"'}
fi; exec ${prefix} \${_whr:+"$_whr"}`
}
