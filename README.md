# pi-swarm

A [Pi](https://github.com/earendil-works/pi) extension that splits a coding task across a coordinator, workers and a verifier who hand off work on a local board. Pi proposes the roles and briefs, you approve before anything starts, and you stay in your normal Pi conversation while the swarm runs. Every member runs on your session's model, such as Qwen3.5-9B served locally by llama.cpp.

The design is in [docs/PLAN.md](docs/PLAN.md).

> **Status: M1 hosted swarm.** `/swarm <goal>` plans with your session's model, and Start spawns one Pi child per worker and verifier on the same model and provider pin. The hosted provider campaign is next.

![The running tray above the editor](docs/screens/7b-running.png)

## Install

Needs Node.js 22.19 or later and [Pi](https://github.com/earendil-works/pi) 1.8 or later (`npm i -g @earendil-works/pi-coding-agent`). Then:

```sh
pi install git:github.com/huggingface/pi-swarm
```

To try it for one session without installing, start Pi with `pi -e git:github.com/huggingface/pi-swarm`. If you installed it from a local clone before, `pi remove` that path first (`pi list` shows it): two copies register the same tools and conflict. Behind an npm mirror that refuses recent releases (`E451`), or from a clean Mac, see [installing the tools](docs/llama-cpp.md#install-the-tools-).

## Try it on a local model

With a recent [llama.cpp](https://github.com/ggml-org/llama.cpp), serve Qwen3.5-9B:

```sh
llama-server -hf unsloth/Qwen3.5-9B-GGUF:Q8_0 --alias qwen3.5-9b --jinja --no-mmproj \
  -ngl 999 -fa on -ctk q8_0 -ctv q8_0 -c 262144 -np 4 --ctx-checkpoints 4 \
  --host 127.0.0.1 --port 8080
```

Create `~/.pi/agent/models.json` (Pi doesn't create it; it sits next to `settings.json`) with the `llamacpp` provider shown in the [quickstart](docs/quickstart-llama-cpp-mac.md#3-connect-pi), or add that entry under `providers` if the file exists. Then start Pi on the model in your project folder and ask for a team:

```sh
pi --provider llamacpp --model qwen3.5-9b
```

In a git repository (even a fresh one with no commits), each member works in its own git worktree and lands commits on a team branch; anywhere else, each member works in a subfolder of its own, and the subfolders are copied into `swarm-output/<run>/` when the run ends. In a repository with no commits, the run starts from a snapshot of your current files, and the result is on `swarm/<run>/main`. Members' write and edit calls are kept to their own folder as a guardrail against mistakes; it is not a sandbox, and bash can write anywhere.

```text
/swarm Build a tiny word-count tool in Python. One worker writes wordcount.py with a function count(text) that returns (lines, words, chars), plus a command-line entry point that prints them for a file. Another worker writes test_wordcount.py with three unittest tests for count(). Use paths relative to the project folder. A verifier then runs python3 -m unittest -v and reports whether the tests pass. Finish only after the verifier reports.
```

The [quickstart](docs/quickstart-llama-cpp-mac.md) shows each step and what success looks like. [docs/llama-cpp.md](docs/llama-cpp.md) covers the model, memory, troubleshooting and teardown.

## Hosted models

Members use whatever provider and model your Pi session runs, so a hosted provider works the same way: start Pi with its `--provider` and `--model`, then run `/swarm`.

## Commands

| Command                                     | Does                                                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `/swarm <goal>`                             | Asks the model to propose a plan (`swarm_plan`), shows it and asks to start, edit a brief or switch to a shared checkout |
| `/swarm board` or `alt+s`                   | Opens the board: roster, numbered posts and the selected message                                                         |
| `/swarm status`                             | Prints members, tokens and cost into the transcript                                                                      |
| `/swarm triage` or `alt+t`                  | Opens stall triage when the monitor has flagged a member                                                                 |
| `/swarm plan <file.json>`                   | Starts a saved plan (`{id, goal, members}`, e.g. an earlier run's `plan.json`) after the same approval                   |
| `/swarm stop [@member]`                     | Stops the swarm, or one member; the board and worktrees are kept                                                         |
| `alt+w`                                     | Hides or shows the tray                                                                                                  |
| `/swarm demo <plan\|running\|board\|stall>` | Loads a fixture scene                                                                                                    |

In the board: `↑↓` select, `enter` expand, `f` follow, `p` filter by member, `tab` switch to the roster, `o` open a member, `n` nudge, `esc` back.

## Policy

Three product decisions are settings, so they are easy to change. Put overrides in `~/.pi/agent/swarm.json` or `.pi/swarm.json` (project wins):

```json
{
	"merge": "user",
	"userPosts": "via-coordinator",
	"stallTriage": "shortcut",
	"maxActiveTurns": 2,
	"budgetUsd": 2
}
```

- `merge`: `user` (the coordinator proposes, you merge) or `coordinator` (it merges after you approve).
- `userPosts`: `via-coordinator` (you talk to the coordinator, which relays) or `direct` (the board also lets you post).
- `stallTriage`: `shortcut` (an alert plus `alt+t`) or `auto-open`.
- `maxActiveTurns`: member turns in flight at once, coordinator included.
- `budgetUsd`: optional cost cap. No new member turn starts once the spend so far plus a reserve for every turn in flight would reach it; held wakes are reported on the board.
- `board`: limits on posts (`maxLen`, `minPostGapS`, `maxPosts`) that `post_message` enforces, and who a post wakes (`wake`: `mention`, `thread`, `channel`).
- `timeLimitMinutes`, `warnMinutes`, `finalMinutes`, `keepGoing`: a timed run warns everyone before the end, sends a final round at the deadline and stops after the grace period; `keepGoing` sends the coordinator back to work when every member is parked. The coordinator is told the time left, and `swarm_finish` is refused before the time warning unless it names a blocker ([docs/swarm-md.md](docs/swarm-md.md#board-rules)).

## Prompts: SWARM.md

Members' prompts, wake messages, the run's keep-going, time-warning and final messages, and the board tools' descriptions come from templated SWARM.md sections. The extension bundles a default; a project overrides any section with `SWARM.md` or `.pi/SWARM.md`. Format and placeholders: [docs/swarm-md.md](docs/swarm-md.md).

## How a run works

1. `/swarm <goal>` sends a planning prompt. The model calls `swarm_plan` with workers and a verifier; you approve the card.
2. Start creates the run's shared branch (`swarm/<run-id>/main`), a git worktree and branch (`swarm/<run-id>/<member>`) per editing worker, and a detached scratch checkout for the verifier, which gets no file-editing tools. Members land work on the shared branch with `git push . HEAD:swarm/<run-id>/main`. Branches start from the current HEAD. In a repository with no commits, they start from a snapshot of your files instead, which leaves out ignored files and the run's own files (`.pi/swarms/`, `swarm-output/`) but keeps the rest of `.pi/`, and every editing member gets a worktree, since there is no shared checkout to land work from. It spawns `pi --mode rpc` children on the session's model and posts each brief to the board. Your session is `@coordinator`.
3. Members coordinate with three tools: `post_message`, `read_board`, and `swarm_wait`, which parks a member as its final call. Parked members make no model calls. An `@mention` of a roster member queues one wake; mentions inside code and unknown names wake nobody. At most `maxActiveTurns` turns run at once, your session's included.
4. Posts that mention `@coordinator` arrive in your session as messages. They start a turn only when the turn limit and budget allow. Posts that arrive during a turn wait until it ends and a new turn is admitted, and are dropped if that turn finished the run. While a swarm runs, your session can also `post_message`, `read_board` and `swarm_finish`.
5. The rule-based monitor checks every 30 s, retries missed wakes and alerts once per blocker (silent member others wait on, repeated failing tool call, mention left unread, nobody runnable). Triage can deliver unread posts, nudge, compact, or replace the member from its brief.
6. `swarm_finish` or `/swarm stop` ends the run. `swarm_finish` is refused until members have landed work and the verifier has signed off on the latest of it, unless it names a blocker. Clean worktrees are removed, and dirty ones and all branches are kept. In subfolder mode, the members' folders are copied into `swarm-output/<run>/<member>/`, never overwriting a file that is already there. In a repository with no commits, `git reset swarm/<run-id>/main` moves your branch and index to the result and leaves your files as they are. `git status` and `git diff` then show where your files differ from the team's result, and `git restore <file>` (or `git restore .`) takes the team's version. If you made no changes during the run, `git reset --hard swarm/<run-id>/main` does both at once.

Each run keeps its files in `.pi/swarms/<run-id>/`: `board.jsonl`, `plan.json`, `members.json`, member sessions, worktrees (or members' `folders/`), each member's `scratch/` folder (the only place outside its workspace it may write, and its `TMPDIR`) and `results.json` (outcome, wall time, per-member tokens in Pi's categories (input, cache reads, cache writes, output; the coordinator's from its session, compaction included), cost, wakes, posts, reads, tool errors, silent members, stalls, the shared branch's commit, the SWARM.md files used, commit and policy). Only the controller writes the board. Members reach it through a Unix socket in a private temp directory.

## Screens

| Plan                              | Board                               | Stall triage                          |
| --------------------------------- | ----------------------------------- | ------------------------------------- |
| ![Plan](docs/screens/7a-plan.png) | ![Board](docs/screens/7c-board.png) | ![Triage](docs/screens/7d-triage.png) |

These are real Pi 1.9.0 captures of the fixture scenes (`/swarm demo …`). `npm run capture` regenerates them: it runs Pi in a pseudo-terminal with a stub router standing in for `router.huggingface.co`, so it makes no network calls. It needs `node-pty`, `@xterm/headless` and `playwright-core` installed where you run it (`npm i --no-save node-pty @xterm/headless playwright-core`) and a Chromium (`CHROMIUM_PATH` or `PLAYWRIGHT_BROWSERS_PATH`).

## Development

Work from a clone, and load it into Pi from there:

```bash
git clone https://github.com/huggingface/pi-swarm.git && cd pi-swarm
npm ci
pi -e .
```

[docs/smoke-plan.json](docs/smoke-plan.json) is a fixed team (a coordinator, two workers and a verifier with a two-file task) for checking a model end to end without the planning step: copy it into a test repository and run `/swarm plan <path>`, where the path is relative to the repository.

```bash
npm run lint       # biome
npm run typecheck  # tsc
npm test           # vitest: unit tests, plus real Pi children against a scripted stub model
npm run check:lockfile  # fail if a locked version was published under 3 days ago
```

Some npm mirrors refuse versions published in the last few days, so CI fails if `package-lock.json` pins one. To bump a dependency, regenerate the lockfile with `npm install --before=<date at least 3 days ago>`.

The integration tests point Pi's `huggingface` provider at a local stub through a temporary `models.json`, so CI makes no paid calls.

Source layout:

- `src/index.ts`: the command, shortcuts, renderers and coordinator tools.
- `src/member.ts`: the extension each member child loads.
- `src/controller/`: children, wakes, worktrees and the monitor.
- `src/board/`: the board store, @mention parsing and the socket.
- `src/ui/`: the screens, as pure functions of a `SwarmSnapshot`. They read it through `src/source.ts` from the controller or the fixtures in `src/fixtures/`.
- `src/policy.ts`: the settings above.

## License

Apache-2.0: see [LICENSE](LICENSE).
