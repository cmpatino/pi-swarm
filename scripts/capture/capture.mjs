// Screenshot rig: real Pi in a pseudo-terminal, the extension loaded from this repo, a stub server
// standing in for the quickstart's llama-server, and every screen rendered to PNG. Makes no network
// calls and needs no model.
// Usage: node scripts/capture/capture.mjs <out-dir> [scene ...]
// Scenes: plan card running board stall triage running-narrow board-narrow (default: all)
// Runs the repo's pinned Pi from node_modules (or PI_BIN, else pi on PATH). Needs node-pty,
// @xterm/headless and playwright-core resolvable from the working directory
// (npm i --no-save node-pty @xterm/headless playwright-core).
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");
const [outArg = "docs/screens", ...only] = process.argv.slice(2);
const out = resolve(outArg);
mkdirSync(out, { recursive: true });
const PORT = 18931;
const GOAL =
	"Build a gguf-peek CLI that prints GGUF metadata and tensor stats, with pytest coverage. One worker on the reader, one on the CLI, and a verifier that runs the tests.";
const PI_BIN = process.env.PI_BIN ?? [join(repo, "node_modules", ".bin", "pi")].find((p) => existsSync(p)) ?? "pi";
// The stub's reply to the planning turn: the swarm_plan call a model would make for GOAL. Only the
// coordinator's requests carry the swarm_plan tool, so members never take it.
const PLAN_STEP = {
	when: '"name":"swarm_plan"',
	tool: {
		name: "swarm_plan",
		arguments: {
			id: "gguf-peek",
			goal: GOAL,
			members: [
				{
					id: "worker-1",
					role: "worker",
					brief: "gguf_peek/reader.py + tests/test_reader.py: header, KV pairs, tensor index",
				},
				{
					id: "worker-2",
					role: "worker",
					brief: "gguf_peek/cli.py + tests/test_cli.py: `gguf-peek FILE` prints aligned tables",
				},
				{ id: "verifier", role: "verifier", brief: 'on each "ready" post: pytest -q on that branch, review the diff' },
			],
		},
	},
};

const work = mkdtempSync(join(tmpdir(), "pi-swarm-capture-"));
const home = join(work, "home");
const project = join(home, "code", "gguf-peek");
mkdirSync(join(home, ".pi", "agent"), { recursive: true });
mkdirSync(project, { recursive: true });
writeFileSync(
	join(home, ".pi", "agent", "models.json"),
	JSON.stringify(
		{
			providers: {
				llamacpp: {
					baseUrl: `http://127.0.0.1:${PORT}/v1`,
					api: "openai-completions",
					apiKey: "none",
					models: [
						{
							id: "qwen3.5-9b",
							name: "Qwen3.5-9B Q8_0 (llama.cpp)",
							reasoning: true,
							input: ["text"],
							contextWindow: 65536,
							maxTokens: 16384,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						},
					],
				},
			},
		},
		null,
		2,
	),
);
// radiusIntroShown: Pi 1.9.1 opens a one-time Radius intro on first start, which takes the keyboard and
// turns the first Enter into a Radius sign-up.
writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ theme: "dark", radiusIntroShown: true }));
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: project });
execFileSync(
	"git",
	["-c", "user.email=capture@example.com", "-c", "user.name=capture", "commit", "-q", "--allow-empty", "-m", "init"],
	{
		cwd: project,
	},
);
const script = join(work, "script.json");
const routerLog = join(work, "router.jsonl");
writeFileSync(script, "[]");
const router = spawn(process.execPath, [join(here, "stub-router.mjs"), String(PORT), script, routerLog], {
	stdio: "ignore",
});

const require = createRequire(join(process.cwd(), "noop.js"));
const pty = require(require.resolve("node-pty"));
const { Terminal } = require(require.resolve("@xterm/headless"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FG = "#dcdde2";
const BG = "#111216";
const PAL = [
	"#1b1c21",
	"#e06c75",
	"#98c379",
	"#e5c07b",
	"#61afef",
	"#c678dd",
	"#56b6c2",
	"#c8ccd4",
	"#5c6370",
	"#ef8a91",
	"#b2d98e",
	"#f0d197",
	"#82c0f3",
	"#d79be6",
	"#7dc9d3",
	"#ffffff",
];
const hex4 = (h) => [1, 3, 5].map((i) => h.slice(i, i + 2).repeat(2)).join("/");
let term;
let proc;
let rows = 42;
const screen = () => {
	const b = term.buffer.active;
	const out = [];
	for (let y = 0; y < rows; y++) out.push(b.getLine(b.viewportY + y)?.translateToString(true) ?? "");
	return out.join("\n");
};
// The visible grid as ANSI SGR text, one line per row, for render.mjs.
function screenAnsi() {
	const b = term.buffer.active;
	const cell = b.getNullCell();
	const lines = [];
	const color = (isRGB, isDef, v, base) =>
		isDef
			? `${base + 9}`
			: isRGB
				? `${base + 8};2;${(v >> 16) & 255};${(v >> 8) & 255};${v & 255}`
				: `${base + 8};5;${v}`;
	for (let y = 0; y < rows; y++) {
		const line = b.getLine(b.viewportY + y);
		let s = "";
		let prev = "";
		for (let x = 0; x < term.cols; x++) {
			const c = line?.getCell(x, cell);
			if (!c || c.getWidth() === 0) continue;
			const sgr = [
				"0",
				c.isBold() ? "1" : "",
				c.isDim() ? "2" : "",
				c.isItalic() ? "3" : "",
				c.isUnderline() ? "4" : "",
				c.isInverse() ? "7" : "",
				color(c.isFgRGB(), c.isFgDefault(), c.getFgColor(), 30),
				color(c.isBgRGB(), c.isBgDefault(), c.getBgColor(), 40),
			]
				.filter(Boolean)
				.join(";");
			if (sgr !== prev) s += `\x1b[${sgr}m`;
			prev = sgr;
			s += c.getChars() || " ";
		}
		lines.push(`${s}\x1b[0m`);
	}
	return `${lines.join("\n")}\n`;
}
async function waitFor(re, ms = 20000) {
	const t0 = Date.now();
	while (Date.now() - t0 < ms) {
		if (re.test(screen())) return;
		await sleep(100);
	}
	throw new Error(`timeout waiting for ${re}\n${screen()}`);
}
const KEYS = { Enter: "\r", Escape: "\x1b", Up: "\x1b[A", Down: "\x1b[B", "M-t": "\x1bt", "M-s": "\x1bs" };
// Type like a person: a burst of input reads as a paste, which changes how Enter is handled.
async function type(text) {
	for (const ch of text) {
		proc.write(ch);
		await sleep(2);
	}
}
const key = (...keys) => {
	for (const k of keys) proc.write(KEYS[k] ?? k);
};
// Enter may first accept an autocomplete item; keep pressing it until the editor is empty.
async function submit(cmd) {
	await type(cmd);
	await sleep(300);
	const probe = cmd.slice(0, 30);
	const inEditor = () => screen().split("\n").slice(-10).join("\n").includes(probe);
	for (let i = 0; i < 6 && inEditor(); i++) {
		key("Enter");
		await sleep(500);
	}
}

function startPi(cols, r) {
	rows = r;
	term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 2000 });
	proc = pty.spawn(PI_BIN, ["-e", repo, "--provider", "llamacpp", "--model", "qwen3.5-9b", "--no-session"], {
		name: "xterm-256color",
		cols,
		rows,
		cwd: project,
		env: {
			PATH: process.env.PATH,
			HOME: home,
			TERM: "xterm-256color",
			COLORTERM: "truecolor",
			LANG: "C.UTF-8",
			// No update check, so no "Update Available" banner in the shots.
			PI_OFFLINE: "1",
		},
	});
	term.onData((d) => proc.write(d));
	proc.onData((d) => {
		term.write(d);
		// Answer colour queries like a real terminal; without them Pi draws no panel backgrounds.
		for (const m of d.matchAll(/\x1b\](10|11|4;(\d+));\?(\x07|\x1b\\)/g)) {
			const c = m[1] === "10" ? FG : m[1] === "11" ? BG : (PAL[Number(m[2])] ?? "#808080");
			proc.write(`\x1b]${m[1]};rgb:${hex4(c)}\x1b\\`);
		}
	});
}
// Wait for Pi to exit before the next session: a dying Pi can hold locks in the shared home.
async function stopPi() {
	if (!proc) return;
	const p = proc;
	proc = undefined;
	const exited = new Promise((r) => p.onExit(r));
	try {
		p.kill();
	} catch {}
	const t = setTimeout(() => {
		try {
			p.kill("SIGKILL");
		} catch {}
	}, 5000);
	await exited;
	clearTimeout(t);
}

async function shot(name, title, cols, rows) {
	await sleep(400);
	const ansi = join(work, `${name}.ansi`);
	writeFileSync(ansi, screenAnsi());
	execFileSync(
		process.execPath,
		[join(here, "render.mjs"), ansi, join(out, `${name}.png`), title, String(cols), String(rows)],
		{
			stdio: "inherit",
		},
	);
	rmSync(join(out, `${name}.html`), { force: true });
	console.log(`wrote ${join(out, `${name}.png`)}`);
}

async function session(cols, rows, fn) {
	startPi(cols, rows);
	try {
		await waitFor(/qwen3\.5-9b/);
		await sleep(1200);
		await fn();
	} finally {
		await stopPi();
	}
}

const scenes = {
	// 7a: /swarm <goal> shows the plan card, briefs included, with the Start confirmation.
	plan: () =>
		session(148, 42, async () => {
			writeFileSync(script, JSON.stringify([PLAN_STEP]));
			await submit(`/swarm ${GOAL}`);
			await waitFor(/Start swarm gguf-peek\?/);
			await shot("7a-plan", "/swarm <goal> · plan and Start confirmation", 148, 42);
		}),
	// The same card from the demo fixture, which /swarm demo plan sends as a message.
	card: () =>
		session(148, 42, async () => {
			await submit("/swarm demo plan");
			await waitFor(/Start swarm gguf-peek\?/);
			await shot("7a-plan-card", "/swarm demo plan · plan card and Start confirmation", 148, 42);
		}),
	// 7b: started; the tray runs above the editor while the coordinator keeps answering.
	running: (cols = 148, name = "7b-running") =>
		session(cols, 42, async () => {
			const started = {
				when: "Members are starting now",
				text: "Started gguf-peek: @worker-1 on the reader, @worker-2 on the CLI, and @verifier runs the tests.",
			};
			writeFileSync(script, JSON.stringify([PLAN_STEP, started]));
			await submit(`/swarm ${GOAL}`);
			await waitFor(/Start swarm gguf-peek\?/);
			key("Enter");
			await waitFor(/on the CLI, and @verifier/);
			writeFileSync(
				script,
				JSON.stringify([
					{
						when: "How long will this take?",
						text: "Hard to say yet: the members have only just read their briefs, and at most two of them run a turn at once. I'm posting your GiB request to @worker-2 now, so it lands before it writes the size column, and I'll tell you here when",
						hang: true,
						prompt: 5400,
					},
				]),
			);
			await submit("How long will this take? And can @worker-2 print sizes in GiB?");
			await waitFor(/here when/);
			await shot(name, `running swarm · tray above the editor · ${cols} columns`, cols, 42);
			key("Escape");
		}),
	// 7c: the board overlay, with the verifier's failure report selected.
	board: (cols = 148, name = "7c-board") =>
		session(cols, 42, async () => {
			await submit("/swarm demo board");
			await waitFor(/Swarm board/);
			key("Up");
			key("Up");
			await waitFor(/Post 10\/12/);
			await shot(name, `/swarm board (alt+s) · ${cols} columns`, cols, 42);
		}),
	// 7d: a stall posts an alert and a shortcut; triage stays closed until asked for.
	stall: () =>
		session(148, 42, async () => {
			await submit("/swarm demo stall");
			await waitFor(/Press alt\+t/);
			await shot("7d-stall-alert", "stall · alert and shortcut, editor stays free", 148, 42);
		}),
	triage: () =>
		session(148, 42, async () => {
			await submit("/swarm demo stall");
			await waitFor(/Press alt\+t/);
			key("M-t");
			await waitFor(/Stall in gguf-peek/);
			await shot("7d-triage", "/swarm triage (alt+t)", 148, 42);
		}),
	"running-narrow": () => scenes.running(96, "7b-running-narrow"),
	"board-narrow": () => scenes.board(96, "7c-board-narrow"),
};

try {
	for (const name of only.length ? only : Object.keys(scenes)) {
		if (!scenes[name]) throw new Error(`unknown scene ${name}`);
		writeFileSync(script, "[]");
		await scenes[name]();
	}
	const calls = existsSync(routerLog) ? execFileSync("wc", ["-l", routerLog], { encoding: "utf8" }).trim() : "0";
	console.log(`stub server requests: ${calls}`);
} finally {
	await stopPi();
	router.kill();
	rmSync(work, { recursive: true, force: true });
}
