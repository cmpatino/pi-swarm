// The bash guardrail, on commands Qwen3.5-9B members ran in two real runs of the README's
// word-count example (paths adapted), and on what each rule must still allow.
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bashRefusal, type GuardContext, parseBash } from "../src/guard.ts";

const root = mkdtempSync(join(tmpdir(), "swarm-guard-"));
const run = "wordcount-tool-20261213-193309-1b13";
const runDir = join(root, ".pi", "swarms", run);
const ws = join(runDir, "worktrees", "worker-2");
const scratch = join(runDir, "scratch", "worker-2");
const verifierWs = join(runDir, "worktrees", "verifier");
for (const d of [ws, scratch, verifierWs, join(runDir, "worktrees", "worker-1")]) mkdirSync(d, { recursive: true });
symlinkSync(root, join(ws, "up"));

const team = `swarm/${run}/main`;
const branches = new Set(["main", team, `swarm/${run}/worker-1`, `swarm/${run}/worker-2`]);
const worker: GuardContext = {
	cwd: ws,
	scratch,
	refs: `swarm/${run}/`,
	own: `swarm/${run}/worker-2`,
	team,
	env: { HOME: join(root, "home"), TMPDIR: scratch, PI_SWARM_SCRATCH: scratch },
	isBranch: (b) => branches.has(b),
};
const verifier: GuardContext = { ...worker, cwd: verifierWs, own: undefined };
const refused = (cmd: string, ctx = worker) => bashRefusal(cmd, ctx);

describe("parseBash", () => {
	it("splits commands, removes quotes and finds what redirections write", () => {
		const cmds = parseBash(`cd "a b" && echo 'x > y' > out.txt 2>&1; cat <<'EOF' > f\ncd /\nEOF\ngit status`);
		expect(cmds.map((c) => c.words.map((w) => w.text))).toEqual([
			["cd", "a b"],
			["echo", "x > y"],
			["cat"],
			["git", "status"],
		]);
		expect(cmds[1]!.writes.map((w) => w.text)).toEqual(["out.txt"]);
		expect(cmds[2]!.writes.map((w) => w.text)).toEqual(["f"]);
	});

	it("reads inside command substitutions and expands known variables", () => {
		const cmds = parseBash('echo "$(cd /x && pwd)" > "$TMPDIR/a"', { TMPDIR: "/s" });
		expect(cmds.map((c) => c.words[0]?.text)).toEqual(["cd", "pwd", "echo"]);
		expect(cmds.at(-1)!.writes[0]).toEqual({ text: "/s/a", dynamic: false });
	});
});

describe("bashRefusal: what the recorded runs did", () => {
	it("refuses leaving the workspace for the user's checkout", () => {
		expect(refused(`cd ${root} && git checkout -b temp-main ce1af49`)).toMatch(/Refused: cd .* leaves your workspace/);
		expect(refused(`cd ${root} && git switch --detach && git log --oneline -5`)).toMatch(/leaves your workspace/);
		expect(refused(`cd ${root} && python3 -m unittest -v test_wordcount`)).toMatch(/leaves your workspace/);
		expect(refused(`cd ${root} && rm -f test_wordcount.py wordcount.py && git status`)).toMatch(/leaves/);
		// Another member's worktree is not this member's either.
		expect(refused(`cd ${join(runDir, "worktrees", "worker-1")} && git checkout --detach`)).toMatch(/leaves/);
		// A symbolic link inside the workspace does not make the user's checkout part of it.
		expect(refused("cd up && git status")).toMatch(/leaves/);
		expect(refused("cd")).toMatch(/leaves/);
	});

	it("refuses temporary files in /tmp and copies into the user's checkout", () => {
		expect(refused('echo -e "hello world\\nthis" > /tmp/test.txt && python3 wordcount.py /tmp/test.txt')).toMatch(
			/writing to \/tmp\/test.txt is outside .* put temporary files in \$TMPDIR/,
		);
		expect(refused(`bash -c 'echo "hello world" > /var/tmp/t1.txt'`)).toMatch(/\/var\/tmp\/t1.txt is outside/);
		expect(refused("mkdir -p /tmp/test_temp && mv test_wordcount.py /tmp/test_temp/")).toMatch(/mkdir \/tmp/);
		expect(refused(`cp ${join(runDir, "worktrees", "worker-1", "wordcount.py")} ${root}/test_wordcount.py`)).toMatch(
			/cp .*test_wordcount.py is outside/,
		);
		expect(refused(`git show 5c6cc80:test_wordcount.py > ${root}/test_wordcount.py`)).toMatch(/outside/);
	});

	it("refuses checking out a branch that is not the member's own, the team branch above all", () => {
		expect(refused(`git checkout ${team}`, verifier)).toMatch(
			/move your checkout off its detached commit.*git checkout --detach <sha>.*Never check out swarm\/.*\/main/,
		);
		expect(refused("git checkout main")).toMatch(/Stay on your branch swarm\/.*\/worker-2/);
		expect(refused(`git switch ${team}`)).toMatch(/Refused/);
		expect(refused("git checkout -b temp-main ce1af49")).toMatch(/outside this run's namespace/);
	});

	it("refuses changing git's settings and pushing to a branch outside the run", () => {
		expect(refused(`git config receive.denyCurrentBranch ignore && git push . HEAD:${team}`)).toMatch(/git config/);
		expect(refused("git config --unset receive.denyCurrentBranch")).toMatch(/git config/);
		expect(refused("git push . HEAD:main")).toMatch(/would update main/);
		expect(refused("git push origin HEAD:refs/heads/main")).toMatch(/would update refs\/heads\/main/);
		expect(refused("git fetch . HEAD:main")).toMatch(/would update main/);
		expect(refused("git branch -f main HEAD")).toMatch(/main is not one of them/);
		expect(refused("git branch -D temp-main")).toMatch(/temp-main/);
		expect(refused("git update-ref refs/heads/main HEAD")).toMatch(/not refs\/heads\/main/);
		expect(refused("git stash")).toMatch(/stash is shared/);
		expect(refused("git worktree remove ../worker-1")).toMatch(/git worktree remove/);
	});

	it("refuses overriding where git works", () => {
		expect(refused(`GIT_DIR=${root}/.git git checkout main`)).toMatch(/pinned/);
		expect(refused(`git --git-dir=${root}/.git status`)).toMatch(/pinned/);
		expect(refused(`git --work-tree ${root} status`)).toMatch(/pinned/);
		expect(refused("unset GIT_DIR GIT_WORK_TREE; git status")).toMatch(/pinned/);
		expect(refused(`env -u GIT_DIR git -C ${root} status`)).toMatch(/pinned/);
		expect(refused(`git -C ${root} switch --detach`)).toMatch(/git -C .* is outside/);
	});
});

describe("bashRefusal: what members still do", () => {
	it("allows the landing flow, tests and reads in the workspace", () => {
		for (const cmd of [
			"git log --oneline -5 && git status && ls -la",
			"git add wordcount.py && git commit -m 'wordcount.py: count(text) and CLI'",
			`git rebase ${team} && git push . HEAD:${team}`,
			`git push -q . HEAD:refs/heads/${team}`,
			"python3 -m unittest -v test_wordcount.py 2>&1 | head -20",
			"echo x > out.txt && cat out.txt > /dev/null 2>&1",
			`echo x > "$TMPDIR/t.txt" && python3 wordcount.py $TMPDIR/t.txt`,
			`printf 'a\\n' > ${scratch}/t.txt && mkdir -p sub/dir && touch sub/dir/a`,
			"cd sub && cd .. && rm -f sub/dir/a",
			`cd ${scratch} && echo hi > x`,
			`cat ${join(runDir, "worktrees", "worker-1", "wordcount.py")} && ls -la ${root}`,
			"git show HEAD~1:wordcount.py | head",
			"git branch -a && git branch --show-current && git branch --contains HEAD",
			`git branch ${`swarm/${run}/worker-2-fix`} && git branch -D ${`swarm/${run}/worker-2-fix`}`,
			"git checkout -- wordcount.py && git checkout HEAD~1 -- test_wordcount.py",
			`git checkout ${team} -- wordcount.py`,
			`git checkout swarm/${run}/worker-2`,
			"git config --get user.name && git config user.email && git config -l",
			"git stash list",
			"git worktree list",
			"git reset --hard HEAD~1",
			`git -C ${ws} status`,
			"cat <<'EOF' > notes.md\ncd /\ngit checkout main\nEOF",
			"python3 -c 'import sys; print(sys.argv)' '> /tmp/x'",
		]) {
			expect(refused(cmd), cmd).toBeUndefined();
		}
	});

	it("lets the verifier check out any commit detached", () => {
		expect(refused("git checkout --detach da32a02", verifier)).toBeUndefined();
		expect(refused(`git switch --detach ${team}`, verifier)).toBeUndefined();
		// A SHA is not a branch: git checks it out detached.
		expect(refused("git checkout da32a02", verifier)).toBeUndefined();
	});

	it("gives a member without a worktree (subfolder or shared) no git rules, only the folder ones", () => {
		const folder: GuardContext = { cwd: ws, scratch, env: worker.env, isBranch: worker.isBranch };
		expect(refused("git checkout main && git config a.b c", folder)).toBeUndefined();
		expect(refused(`cd ${root}`, folder)).toMatch(/leaves/);
		expect(refused("echo x > /tmp/x", folder)).toMatch(/outside/);
	});
});
