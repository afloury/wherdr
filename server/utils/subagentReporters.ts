// Scripts loaded into a single harness launch to publish its running subagents.
// omp writes to $WHERDR_SUBAGENT_DIR (exported by the launcher), Claude to its plugin root.
// Snapshot: { at, agents: [{ id, parentId?, name, model?, activity?, startedAt, running }] },
// rewritten every 2 s and removed when the harness exits.

const helpers = String.raw`// Short label without anything that looks like a path.
const label = (text) => (text && text.replace(/\S*[\/\\]\S*/g, "").replace(/\s+/g, " ").trim().slice(0, 80)) || undefined;

function runningTree(roster) {
	const shown = new Set();
	for (const r of roster.values()) {
		if (r.status !== "running") continue;
		for (let a = r; a && !shown.has(a); a = roster.get(a.parentId)) shown.add(a);
	}
	return shown;
}`

/** omp extension (`-e <file>.js`). */
export const ompReporter: string = String.raw`import { AgentRegistry } from "@oh-my-pi/pi-coding-agent";
import { renameSync, rmSync, writeFileSync } from "node:fs";

const FILE = process.env.WHERDR_SUBAGENT_DIR + "/snapshot.json";

${helpers}

export default function (pi) {
	let ctx, timer;

	const publish = () => {
		try {
			// A switched-away session's agents stay registered: keep those filed under the current one.
			const session = ctx.sessionManager.getSessionFile();
			const root = session && session.replace(/\.jsonl$/, "/");
			const refs = new Map();
			for (const r of AgentRegistry.global().list()) {
				if (r.kind === "sub" && (!root || (r.sessionFile && r.sessionFile.startsWith(root)))) refs.set(r.id, r);
			}
			const agents = [];
			for (const r of runningTree(refs)) {
				const model = r.session && r.session.model;
				agents.push({
					id: r.id,
					parentId: refs.has(r.parentId) ? r.parentId : undefined,
					name: r.id,
					model: model ? model.provider + "/" + model.id : r.history && r.history.resolvedModel,
					activity: label(r.activity),
					startedAt: r.createdAt,
					running: r.status === "running",
				});
			}
			writeFileSync(FILE + ".tmp", JSON.stringify({ at: Date.now(), agents }));
			renameSync(FILE + ".tmp", FILE);
		} catch {}
	};

	const update = (_event, c) => {
		try {
			if (c.agent.kind !== "main") return;
			ctx = c;
			if (!timer) {
				timer = setInterval(publish, 2000);
				timer.unref();
			}
			publish();
		} catch {}
	};
	pi.on("session_start", update);
	pi.on("session_switch", update);
	pi.on("session_branch", update);
	pi.on("session_shutdown", (_event, c) => {
		try {
			if (c.agent.kind !== "main") return;
			clearInterval(timer);
			timer = undefined;
			rmSync(FILE, { force: true });
		} catch {}
	});
}
`;

/** Claude Code mod: the hooks module (`hooks/register.js`) of a `--plugin-dir` plugin. */
export const claudeReporter: string = String.raw`${helpers}

let pending;
// Agents of a conversation left by /clear or /resume: the process and its roster go on.
const left = new Set();

// Claude only allows passing $ to module-level functions.
function publish($) {
	if (!pending) pending = writeSnapshot($).finally(() => { pending = undefined; });
	return pending;
}

async function writeSnapshot($) {
	try {
		const roster = new Map();
		for (const a of await $.agent.list()) {
			if (!left.has(a.id)) roster.set(a.id, a);
		}
		const agents = [];
		for (const a of runningTree(roster)) {
			agents.push({
				id: a.id,
				parentId: roster.has(a.parentId) ? a.parentId : undefined,
				name: label(a.name) || a.type,
				model: a.model,
				activity: label(a.description),
				startedAt: a.startTime,
				running: a.status === "running",
			});
		}
		const file = $.plugin.root + "/snapshot.json";
		await $.fs.write(file + ".tmp", JSON.stringify({ at: await $.clock.now(), agents }));
		await $.fs.rename(file + ".tmp", file);
	} catch {}
}

export function register(on) {
	let timer;
	on("session.start", async ($, e, next) => {
		try {
			if (timer) timer.cancel();
			timer = $.clock.every(2000, () => publish($));
			// Not awaited: the session never waits on the report.
			void publish($);
		} catch {}
		return next(e);
	});

	// No session.start follows /clear or /resume, so the timer keeps running through them.
	on("session.end", async ($, e, next) => {
		try {
			if (e.reason === "clear" || e.reason === "resume") {
				for (const a of await $.agent.list()) left.add(a.id);
				// A tick may already have captured the old roster.
				await pending;
				await publish($);
			} else {
				if (timer) timer.cancel();
				timer = undefined;
				await pending;
				await $.fs.remove($.plugin.root + "/snapshot.json");
			}
		} catch {}
		return next(e);
	});
}
`;
