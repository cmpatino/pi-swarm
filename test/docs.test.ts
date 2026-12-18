// Keeps the README, the quickstart, the llama.cpp guide, their models.json and the test plan in step,
// so the copy-paste setup cannot drift from the repo.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { buildPlan, hostedModelFrom, type PlanInput } from "../src/plan.ts";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const PAGES = ["README.md", "docs/quickstart-llama-cpp-mac.md", "docs/llama-cpp.md"] as const;
const page = Object.fromEntries(PAGES.map((p) => [p, read(p)])) as Record<(typeof PAGES)[number], string>;
const quickstart = page["docs/quickstart-llama-cpp-mac.md"];
const guide = page["docs/llama-cpp.md"];
/** Every page: each check below holds for each command and config in any of them. */
const doc = PAGES.map((p) => page[p]).join("\n");
const pkg = JSON.parse(read("package.json"));
const modelsPath = join(root, "docs/llama-cpp.models.json");
const provider = JSON.parse(read("docs/llama-cpp.models.json")).providers.llamacpp;
/** The one model the README, the quickstart and the guide serve. */
const MAC = "qwen3.5-9b";
/** How the docs install the extension, from package.json's repository: git:github.com/<owner>/<repo>. */
const SOURCE = `git:${String(pkg.repository.url)
	.replace(/^git\+https:\/\//, "")
	.replace(/\.git$/, "")}`;
/** Where `pi install` clones that source. */
const CLONE = `~/.pi/agent/git/${SOURCE.slice("git:".length)}`;

const shBlocks = (text: string) => [...text.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
/** How llama.cpp starts its server: `llama serve` (or its alias `llama server`), or the older `llama-server`. */
const SERVE = /^(?:llama serve|llama server|llama-server) /;
/** Each server command in a shell block that serves a model, with its continuation lines joined. */
const commands = shBlocks(doc)
	.map((b) => b.replace(/\\\n\s*/g, " "))
	.flatMap((b) => b.split("\n").filter((l) => SERVE.test(l.trimStart()) && l.includes(" -hf ")))
	.map((c) => c.trim().replace(/\s+/g, " "));
const flag = (cmd: string, ...names: string[]) => {
	for (const n of names) {
		const m = cmd.match(new RegExp(`(?:^|\\s)${n}\\s+(\\S+)`));
		if (m) return m[1];
	}
	return undefined;
};
const all = (re: RegExp, text = doc) => [...text.matchAll(re)].map((m) => m[1] ?? "");
const mac = () => commands.filter((c) => flag(c, "--alias") === MAC);

async function registry(path: string): Promise<ModelRegistry> {
	const dir = mkdtempSync(join(tmpdir(), "swarm-docs-"));
	const runtime = await ModelRuntime.create({
		modelsPath: path,
		authPath: join(dir, "auth.json"),
		modelsStorePath: join(dir, "models-store.json"),
		refreshOnCreate: false,
	});
	return new ModelRegistry(runtime);
}

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens. */
const slug = (heading: string) =>
	heading
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s-]/gu, "")
		.replace(/\s/g, "-");
const anchors = (md: string) => [...md.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1] ?? ""));

describe("llama.cpp docs", () => {
	it("models.json passes Pi's own schema and defines every documented llamacpp model", async () => {
		const reg = await registry(modelsPath);
		expect(reg.getError()).toBeUndefined();
		const ids = all(/--model ([^\s`]+)/g)
			.map((id) => id.replace(/[.,]+$/, ""))
			.filter((id) => !id.includes("/"));
		expect(new Set(ids)).toEqual(new Set([MAC]));
		for (const id of new Set(ids)) {
			const model = reg.find("llamacpp", id);
			expect(model, id).toBeDefined();
			expect(model?.api).toBe("openai-completions");
		}
	});

	it("names one model: models.json defines only it, and no page recommends another", () => {
		expect(provider.models.map((m: { id: string }) => m.id)).toEqual([MAC]);
		for (const p of PAGES) expect(page[p], p).not.toMatch(/nanbeige|qwen3\.8|lfm|gemma|\b27b\b/i);
	});

	it("each --alias names a model in models.json", () => {
		const aliases = all(/--alias (\S+)/g).map((a) => a.replace(/`$/, ""));
		expect(new Set(aliases)).toEqual(new Set([MAC]));
		const ids = provider.models.map((m: { id: string }) => m.id);
		for (const a of aliases) expect(ids).toContain(a);
	});

	it("each server command matches its model's contextWindow and the provider's port", () => {
		expect(commands.length).toBeGreaterThanOrEqual(3);
		for (const cmd of commands) {
			const model = provider.models.find((m: { id: string }) => m.id === flag(cmd, "--alias"));
			expect(model, cmd).toBeDefined();
			const ctx = Number(flag(cmd, "-c", "--ctx-size"));
			const slots = Number(flag(cmd, "-np", "--parallel"));
			expect(ctx / slots, cmd).toBe(model.contextWindow);
			expect(/\s--jinja(\s|$)/.test(cmd), cmd).toBe(true);
			expect(provider.baseUrl).toBe(`http://${flag(cmd, "--host")}:${flag(cmd, "--port")}/v1`);
		}
	});

	it("the README, the quickstart and the guide serve the same Qwen3.5-9B command", () => {
		expect(mac().length).toBe(PAGES.length);
		for (const p of PAGES)
			expect(
				shBlocks(page[p])
					.join("\n")
					.replace(/\\\n\s*/g, " "),
				p,
			).toContain(`--alias ${MAC}`);
		expect(new Set(mac()).size).toBe(1);
	});

	it("every page that serves a model uses the same command for it", () => {
		const byAlias = new Map<string, Set<string>>();
		for (const c of commands)
			byAlias.set(flag(c, "--alias") ?? "", (byAlias.get(flag(c, "--alias") ?? "") ?? new Set()).add(c));
		for (const [alias, cmds] of byAlias) expect(cmds.size, alias).toBe(1);
	});

	it("docs/smoke-plan.json builds, fits the Mac command's slots and maxActiveTurns, and mentions only its roster", () => {
		const raw = JSON.parse(read("docs/smoke-plan.json")) as PlanInput;
		const model = provider.models.find((m: { id: string }) => m.id === MAC);
		const plan = buildPlan(
			raw,
			hostedModelFrom({
				id: MAC,
				provider: "llamacpp",
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
			}),
		);
		const thinking = plan.members.filter((m) => m.role !== "monitor");
		expect(thinking.map((m) => m.id)).toEqual(["coordinator", "impl", "tests", "verifier"]);

		expect(Number(flag(mac()[0] ?? "", "-np"))).toBe(thinking.length);
		const turns = all(/"maxActiveTurns": (\d+)/g, guide).map(Number);
		expect(turns.length).toBeGreaterThan(0);
		for (const t of turns) expect(t).toBe(thinking.length);

		// The verifier's checkout stays detached: the guard refuses putting it on a branch.
		const verifier = raw.members.find((m) => m.role === "verifier")!;
		expect(verifier.brief).not.toMatch(/check out the team branch,/);
		expect(verifier.brief).toMatch(/git checkout --detach/);
		expect(verifier.brief).toMatch(/git rev-parse/);

		const ids = new Set(thinking.map((m) => m.id));
		for (const m of raw.members) {
			for (const [, who] of m.brief.matchAll(/@([a-z0-9-]+)/g)) expect(ids, `${m.id} mentions @${who}`).toContain(who);
		}
	});
});

describe("quickstart", () => {
	it("is four steps, with no path to a pi-swarm checkout", () => {
		expect(all(/^## (\d)\. /gm, quickstart)).toEqual(["1", "2", "3", "4"]);
		expect(quickstart).not.toMatch(/~\/\.pi\/agent\/git|\/path\/to|~\/pi-swarm/);
	});

	it("runs the swarm from the user's own repository, with no setup commands", () => {
		const step4 = quickstart.slice(quickstart.indexOf("## 4. "), quickstart.indexOf("## More detail"));
		expect(shBlocks(step4)).toEqual([`pi --provider llamacpp --model ${MAC}\n`]);
	});

	it("its models.json passes Pi's schema and matches docs/llama-cpp.models.json", async () => {
		const [block] = all(/```json\n([\s\S]*?)```/g, quickstart);
		const snippet = JSON.parse(block ?? "");
		const file = join(mkdtempSync(join(tmpdir(), "swarm-docs-")), "models.json");
		writeFileSync(file, JSON.stringify(snippet));
		const reg = await registry(file);
		expect(reg.getError()).toBeUndefined();
		expect(reg.find("llamacpp", MAC)).toBeDefined();

		const { models, ...rest } = snippet.providers.llamacpp;
		const { models: repoModels, ...repoRest } = provider;
		expect(rest).toEqual(repoRest);
		expect(models.map((m: { id: string }) => m.id)).toEqual([MAC]);
		const served = all(/--alias (\S+)/g, shBlocks(quickstart).join("\n"));
		expect(served).toEqual(models.map((m: { id: string }) => m.id));
		for (const m of models) {
			const repo = repoModels.find((r: { id: string }) => r.id === m.id);
			for (const [k, v] of Object.entries(m)) expect(repo[k], `${m.id}.${k}`).toEqual(v);
		}
	});

	it("the README asks for the same swarm as the quickstart", () => {
		const prompts = all(/^(\/swarm \S.*)$/gm, quickstart);
		expect(prompts).toHaveLength(1);
		expect(page["README.md"]).toContain(prompts[0]);
	});
});

describe("install and paths", () => {
	it("every page installs the extension from its repository, never from a local path", () => {
		expect(SOURCE).toBe("git:github.com/huggingface/pi-swarm");
		for (const p of PAGES) {
			expect(page[p], p).toMatch(new RegExp(`^pi install ${SOURCE}$`, "m"));
			for (const [, src] of page[p].matchAll(/pi (?:install|-e) (\S+)/g)) {
				if (p === "README.md" && src === ".") continue;
				expect((src ?? "").replace(/[`.,]+$/, ""), `${p}: ${src}`).toBe(SOURCE);
			}
			expect(page[p], p).not.toMatch(/\/path\/to\/pi-swarm|~\/pi-swarm/);
		}
	});

	it("installs the Pi version, cutoff and Node floor the repo pins", () => {
		const pi = pkg.devDependencies["@earendil-works/pi-coding-agent"];
		const node = pkg.engines.node.replace(/^>=/, "");
		expect(all(/pi-coding-agent@(\d[\d.]*\d)/g)).toEqual([pi]);
		expect(all(/`pi --version` should print `(\S+)`/g)).toEqual([pi]);
		expect(new Set(all(/--before=(\d{4}-\d{2}-\d{2})/g)).size).toBe(1);
		expect(all(/`node -v` should print v(\S+) or later/g)).toEqual([node]);
		expect(page["README.md"]).toContain(`Node.js ${node.replace(/\.0$/, "")} or later`);
	});

	it("names the installed clone once, and every link and anchor exists", () => {
		expect(guide).toContain(`clones it into \`${CLONE}\``);
		expect(doc.split(CLONE).length - 1, "only the install note names the clone").toBe(1);

		for (const p of PAGES) {
			for (const [, file, anchor] of page[p].matchAll(/\]\(([\w./-]*\.md)?(?:#([\w-]+))?\)/g)) {
				const target = file ? join(dirname(p), file) : p;
				expect(existsSync(join(root, target)), `${p}: ${file}`).toBe(true);
				if (anchor) expect(anchors(read(target)), `${p}: ${file ?? ""}#${anchor}`).toContain(anchor);
			}
		}
		expect(page["README.md"]).toContain("](docs/quickstart-llama-cpp-mac.md)");
	});

	it("checks the server on the provider's port with the served model id", () => {
		const port = new URL(provider.baseUrl).port;
		const ports = all(/(?:localhost|127\.0\.0\.1):(\d+)/g);
		expect(ports.length).toBeGreaterThanOrEqual(4);
		for (const p of ports) expect(p).toBe(port);
		const ids = provider.models.map((m: { id: string }) => m.id);
		for (const id of all(/"model": "([^"]+)"/g)) expect(ids).toContain(id);
	});

	it("has no comments in shell blocks, which interactive zsh would pass on as arguments", () => {
		for (const block of shBlocks(doc)) {
			for (const line of block.split("\n")) expect(line, line).not.toMatch(/(^|\s)#(\s|$)/);
		}
	});

	it("leaves config files and the cache to the user: no shell block writes, copies or deletes files", () => {
		for (const block of shBlocks(doc)) {
			for (const line of block.split("\n")) {
				expect(line, line).not.toMatch(/>|(^|\s)(cp|mv|rm|tee|mktemp|mkdir)\s|^\s*[A-Z_]+=/);
			}
		}
		const [org, repo] = (flag(mac()[0] ?? "", "-hf") ?? "").replace(/:.*$/, "").split("/");
		expect(guide).toContain(`~/.cache/huggingface/hub/models--${org}--${repo}`);
	});
});
