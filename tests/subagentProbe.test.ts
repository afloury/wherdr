import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { subagentProbe } from '../server/utils/subagentProbe'

it('shows only the current owner’s fresh roster and sweeps the crashed launch', () => {
  const home = mkdtempSync(join(tmpdir(), 'roster-'))
  try {
    const result = execFileSync('python3', ['-IS', '-c', String.raw`
import json, os, pathlib, subprocess, sys, time
probe = sys.stdin.read()
base = pathlib.Path.home()/'.cache/wherdr/agents'
def launch(pid, start, stamp):
    d = base/(str(pid)+'.ABCDEFGH')
    d.mkdir(parents=True)
    (d/'owner').write_text(start)
    (d/'snapshot.json').write_text(json.dumps({'at':stamp,'agents':[{'id':'one','running':True,'private':'not a label'}]}))
    return d
pid = os.getpid()
start = subprocess.check_output(['ps','-p',str(pid),'-o','lstart='],text=True).strip()
now = time.time()*1000
d = launch(pid, start, now)
dead = subprocess.Popen(['true']); dead.wait()
gone = launch(dead.pid, start, now)
def read():
    return json.loads(subprocess.check_output([sys.executable,'-IS','-c',probe],input=json.dumps([{'program':'omp','pid':pid}]), text=True))
fresh = read()
(d/'owner').write_text('previous launch')
wrong = read()
(d/'owner').write_text(start)
(d/'snapshot.json').write_text(json.dumps({'at':now-30000,'agents':[]}))
print(json.dumps([fresh,wrong,read(),gone.exists(),d.exists()]))
`], { env: { ...process.env, HOME: home, LC_ALL: 'C' }, input: subagentProbe, encoding: 'utf8' })
    expect(JSON.parse(result)).toEqual([[{ agents: [{ id: 'one', running: true }] }], [false], [false], false, true])
  } finally { rmSync(home, { recursive: true, force: true }) }
})
