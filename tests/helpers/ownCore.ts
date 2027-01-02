// A fake machine's own herdr-core, for tests whose `call` answers terminal.list: asked there
// (pmPresence.ts, `connect`), it gives the terminals that call lists for it. `deps.call` may be
// replaced later; no wait between the two reads that prove an agent gone.
type Call = (method: string, p: Record<string, unknown>, ms?: number) => Promise<unknown>
interface Listed { terminals: { address: string }[], machines?: { name: string, state: string }[] }
const UP = { uptime_ms: 3_600_000 }

export function withOwnCore<D extends object>(deps: D, status: () => object = () => UP): D {
  let raw = (deps as { call: unknown }).call as Call
  const wrap = (raw: Call): Call => async (method, p, ms) => {
    const argv = method === 'machine.exec' ? p.argv as string[] : []
    if (method === 'machine.list') {
      const r = await raw(method, p, ms).catch(() => undefined) as { machines?: { name: string }[] } | undefined
      const machines = r?.machines ?? (deps as unknown as { machines: () => { label: string, local?: boolean }[] }).machines().filter(m => !m.local).map(m => ({ name: m.label, state: 'connected' }))
      return { machines: machines.map(m => ({ id: `core-${m.name}`, ...m })) }
    }
    if (method === 'server.status') {
      const r = await raw(method, p, ms) as { uptime_ms?: number } | undefined
      return typeof r?.uptime_ms === 'number' ? r : { ...status(), ...r }
    }
    if (!argv[2]?.includes('connect "$@"')) return raw(method, p, ms)
    const on = p.on as string
    const list = await raw('terminal.list', JSON.parse(argv[4]!.split('\n')[2]!).params, ms) as Listed
    if (list.machines?.some(m => m.name === on && m.state !== 'connected')) throw new Error('unreachable')
    const terminals = list.terminals.filter(t => !t.address?.includes('/') || t.address.startsWith(`${on}/`)).map(t => ({ ...t, address: t.address?.replace(`${on}/`, '') }))
    const out = [{ core: { id: `core-${on}` } }, status(), { terminals }].map((result, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, result })).join('\n')
    return { code: 0, stdout: Buffer.from(out).toString('base64') }
  }
  return Object.defineProperty({ confirmMs: 0, ...deps }, 'call', { get: () => wrap(raw), set: (next: Call) => { raw = next }, enumerable: true, configurable: true }) as D
}
