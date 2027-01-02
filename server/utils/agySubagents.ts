// Runs in subagentProbe on the terminal's host. Read summary metadata only;
// the child DB is optional and supplies just its latest generation's model.
export const agyProbe = String.raw`
def agyFields(data, wanted):
    # Protobuf: retain only requested varints and length-delimited fields.
    data = memoryview(data or b'')
    i, fields = 0, {}
    def varint():
        nonlocal i
        n = 0
        for shift in range(0, 70, 7):
            b = data[i]; i += 1
            n |= (b & 127) << shift
            if b < 128: return n
        raise ValueError()
    try:
        while i < len(data):
            tag, wire = divmod(varint(), 8)
            if not tag: return {}
            if wire == 0: value = varint()
            elif wire in (1, 2, 5):
                size = varint() if wire == 2 else (8 if wire == 1 else 4)
                if size > len(data) - i: return {}
                value = data[i:i+size] if wire == 2 else None
                i += size
            else: return {}
            if tag in wanted: fields[tag] = value
    except (IndexError, ValueError): return {}
    return fields

def agyTime(blob):
    if not isinstance(blob, memoryview): return 0
    parts = agyFields(blob, (1, 2))
    s, ns = parts.get(1), parts.get(2, 0)
    if isinstance(s, int) and 0 < s < 253402300800 and isinstance(ns, int) and 0 <= ns < 1000000000:
        return s * 1000 + ns // 1000000
    return 0

def agyModel(path):
    try:
        row = db(path).execute('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').fetchone()
        if row:
            meta = agyFields(row[0], (1,)).get(1)
            model = agyFields(meta, (19,)).get(19)
            if isinstance(model, memoryview): return bytes(model).decode('utf8')
    except (OSError, sqlite3.Error, TypeError, UnicodeError): pass

def agy(p):
    base = Path(os.getenv('ANTIGRAVITY_APP_DATA_DIR') or home/'.gemini/antigravity-cli')
    uuid = r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
    presence = re.compile(re.escape(str(base/'presence')) + '/(' + uuid + r')\.lock')
    owners = [(pid, m[1]) for pid in tree(p['pid']) if procs[pid][2] == 'agy'
              for path in files(pid) if (m := presence.fullmatch(path)) and locked(pid, path)]
    if len(owners) != 1: return None
    pid, root = owners[0]
    if p.get('root') and p['root'] != root: return None
    start = procs[pid][1]
    since = int(time.mktime(time.strptime(start, '%a %b %d %H:%M:%S %Y'))) * 1000
    owner = [pid, start, root]
    prev = p.get('seen') or {}
    seen = set(prev['ids']) if prev.get('owner') == owner else set()
    child = re.compile(re.escape(str(base/'conversations')) + '/(' + uuid + r')\.db')
    seen.update(m[1] for path in files(pid) if (m := child.fullmatch(path)) and m[1] != root)
    result = {'root': root, 'seen': {'owner': owner, 'ids': sorted(seen)}, 'agents': None}
    rows = db(base/'conversation_summaries.db').execute('''
        WITH RECURSIVE family(id) AS (
            SELECT conversation_id FROM conversation_summaries
            WHERE conversation_id = ? AND coalesce(parent_conversation_id, '') = ''
            UNION
            SELECT c.conversation_id FROM conversation_summaries c JOIN family f ON c.parent_conversation_id = f.id
        ), relevant(id) AS (
            SELECT id FROM family JOIN conversation_summaries ON conversation_id = id
            WHERE id = ? OR (not_fully_idle = 1 AND killed = 0)
            UNION
            SELECT parent_conversation_id FROM relevant JOIN conversation_summaries ON conversation_id = id
            WHERE id != ?
        )
        SELECT id, parent_conversation_id, agent_name, title, not_fully_idle = 1 AND killed = 0, raw_summary
        FROM relevant JOIN conversation_summaries ON conversation_id = id''', (root, root, root))
    agents, keep, found = {}, set(), False
    for id, parent, name, title, active, raw in rows:
        if id == root:
            found = True
            continue
        if not re.fullmatch(uuid, id) or active is None: return result
        times = agyFields(raw, (3, 7))
        created = agyTime(times.get(7))
        # IDLE includes a child waiting on a tool. A crashed process also
        # leaves busy rows behind. ps gives the new owner's start to 1 s.
        if active and id not in seen and created < since + 1000:
            changed = agyTime(times[3]) if 3 in times else created
            if not changed or changed >= since - 1000: return result
            active = False
        a = agents[id] = {'id': id, 'name': name or id, 'startedAt': created, 'running': bool(active)}
        if parent != root: a['parentId'] = parent
        if active:
            if title: a['activity'] = ' '.join(title.split())[:100]
            model = agyModel(base/'conversations'/(id + '.db'))
            if model: a['model'] = model
    if not found: return result
    for a in agents.values():
        if not a['running']: continue
        while a['id'] not in keep:
            keep.add(a['id'])
            if 'parentId' not in a: break
            a = agents[a['parentId']]
    result['agents'] = [a for id, a in agents.items() if id in keep]
    return result
`
