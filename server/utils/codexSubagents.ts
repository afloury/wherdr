// Codex adapter of the host probe (subagentProbe.ts), which provides the Python globals.
//
// A terminal is bound to one root thread only by proof: the root it writes itself
// (the one with exactly this title and folder when /new left it several), or, for
// a shared app-server, the proven thread id or a unique title and folder. A child
// runs only while the root's writer also holds the child and its latest own turn
// is inProgress (a crash leaves inProgress rows and open edges behind). The writer
// holds a lock (locked()) on Linux and keeps the rollout open (files()) on a Mac.
export const codexProbe = String.raw`
def codex(p):
    codex_home = Path(os.environ.get('CODEX_HOME') or home / '.codex')
    locks = Path(os.path.realpath(codex_home / 'thread-writer-locks'))

    def argv(pid):
        try:
            return Path('/proc/%d/cmdline' % pid).read_bytes().decode(errors='replace').split('\0')
        except OSError:
            import subprocess
            return subprocess.run(['ps', '-p', str(pid), '-o', 'args='], capture_output=True, text=True).stdout.split()

    codexes = {q for q, v in procs.items() if v[2].startswith('codex')}
    in_terminal = tree(p['pid'])
    servers = {q for q in codexes if 'app-server' in argv(q)}
    mine = in_terminal - servers
    if not mine & codexes:
        return None

    mac = sys.platform == 'darwin'

    def writers(thread, rollout, pids):
        if mac:
            path = os.path.realpath(rollout)
            return {q for q in pids if path in files(q)}
        return {q for q in pids if locked(q, locks / (thread + '.lock'))}

    state = db(codex_home / 'state_5.sqlite')
    history = None
    try:
        def parent_of(thread):
            return state.execute('SELECT 1 FROM thread_spawn_edges WHERE child_thread_id=?', (thread,)).fetchone()

        def rollout_of(thread):
            row = state.execute('SELECT rollout_path FROM threads WHERE id=?', (thread,)).fetchone()
            return row['rollout_path'] if row else None

        owned = set()
        if mac:
            sessions = os.path.realpath(codex_home / 'sessions') + os.sep
            for q in mine:
                # rollout-<time>-<thread id>.jsonl
                owned.update(f[-42:-6] for f in files(q) if f.startswith(sessions) and f.endswith('.jsonl'))
        elif locks.is_dir():
            owned.update(f.stem for f in locks.glob('*.lock') if any(locked(q, f) for q in mine))
        owned = [t for t in owned if not parent_of(t)]
        root, title = p.get('root'), p.get('title')

        def titled():
            if not title or not p.get('cwd'):
                return []
            return [r['id'] for r in state.execute(
                'SELECT id FROM threads WHERE archived=0 AND cwd=? AND trim(name)=?', (p['cwd'], title))
                if not parent_of(r['id'])]

        if owned:
            # /new keeps the old writer: only the title tells which root is shown.
            if len(owned) > 1:
                owned = [t for t in titled() if t in owned]
                if len(owned) != 1:
                    return None
            root = owned[0]
            writer = writers(root, rollout_of(root) or '', mine)
        else:
            if root:
                row = state.execute('SELECT name FROM threads WHERE id=?', (root,)).fetchone()
                if not row or parent_of(root) or (title and row['name'] and row['name'].strip() != title):
                    return None
            else:
                found = titled()
                if len(found) != 1:
                    return None
                root = found[0]
            rollout = rollout_of(root)
            writer = writers(root, rollout, servers) if rollout else set()
        if not writer:
            return None

        rows, parents, running = {}, {}, {}
        queue, seen = [root], {root}
        while queue:
            parent = queue.pop()
            for edge in state.execute('SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id=?', (parent,)).fetchall():
                child = edge[0]
                if child in seen:
                    continue
                seen.add(child)
                queue.append(child)
                row = state.execute('SELECT rollout_path, model, agent_nickname, agent_path, agent_role, created_at_ms FROM threads WHERE id=?', (child,)).fetchone()
                rows[child], parents[child] = row, parent
                if not (writers(child, row['rollout_path'], writer) if row else not mac and any(locked(q, locks / (child + '.lock')) for q in writer)):
                    continue
                history = history or db(codex_home / 'thread_history_1.sqlite')
                latest = 'SELECT turn_id, status, started_at FROM thread_turns WHERE thread_id=? AND rollout_ordinal>=? ORDER BY rollout_ordinal DESC LIMIT 1'
                try:
                    with open(row['rollout_path'], 'rb') as f:
                        meta = json.loads(f.readline(4 << 20))['payload']
                    start = int(meta['subagent_history_start_ordinal'])
                    if meta['id'] != child or meta['parent_thread_id'] != parent or meta['thread_source'] != 'subagent':
                        raise ValueError
                except (OSError, ValueError, KeyError, TypeError):
                    # Possibly running but unreadable: no count rather than a wrong one.
                    turn = history.execute(latest, (child, 0)).fetchone()
                    if turn and turn['status'] == 'inProgress':
                        return None
                    continue
                # Turns before the boundary are the parent's history, copied into the child.
                turn = history.execute(latest, (child, start)).fetchone()
                if turn and turn['status'] == 'inProgress':
                    running[child] = turn

        shown = set()
        for child in running:
            while rows.get(child) and child not in shown:
                shown.add(child)
                child = parents[child]

        agents = []
        for child in sorted(shown, key=lambda c: (rows[c]['created_at_ms'] or 0, c)):
            row, turn = rows[child], running.get(child)
            agent = {
                'id': child,
                'name': row['agent_nickname'] or (row['agent_path'] or '').rstrip('/').rsplit('/', 1)[-1] or row['agent_role'] or child[:8],
                'startedAt': turn['started_at'] * 1000 if turn and turn['started_at'] else row['created_at_ms'] or 0,
                'running': turn is not None,
            }
            if parents[child] != root:
                agent['parentId'] = parents[child]
            if row['model']:
                agent['model'] = row['model']
            if turn:
                item = history.execute("SELECT substr(json_extract(item_json, '$.text'), 1, 1000) FROM thread_items WHERE thread_id=? AND turn_id=? AND item_type='agentMessage' ORDER BY rollout_ordinal DESC LIMIT 1", (child, turn['turn_id'])).fetchone()
                text = ' '.join(str(item[0] or '').split()) if item else ''
                if text:
                    agent['activity'] = text[:200]
            agents.append(agent)
        return {'agents': agents, 'root': root}
    finally:
        state.close()
        if history:
            history.close()
`
