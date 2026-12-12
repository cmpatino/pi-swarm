# SWARM.md

SWARM.md is the prompt layer of a swarm. Its sections make up each member's prompt, the messages that wake a member or the coordinator, the run's keep-going, time-warning and final messages, and the descriptions of the board tools. The extension ships a default, [src/prompts/SWARM.md](../src/prompts/SWARM.md), adapted from the team's [aops-math prompt](https://github.com/huggingface/legion/blob/61db7a0e3ff286648971bf15ba2963336cb37978/experiments/aops-math/team.md) for coding work.

## Where it comes from

A project overrides the default the way it adds an AGENTS.md:

1. `$PI_SWARM_MD`: one or more files separated by `:`, laid over each other in order (a benchmark harness can use it for A/B runs);
2. otherwise `.pi/SWARM.md` at the repository root;
3. otherwise `SWARM.md` at the repository root.

The repository root is found from where `/swarm` runs, so a subdirectory uses the same files. Outside git, both are looked up in the current directory.

The project's file is laid over the bundled one section by section. A section it leaves out keeps the default, and a section it leaves empty is switched off. `results.json` and `plan.json` record the files used and a hash of their text.

## Format

Each `## name` heading starts a section. Text before the first heading is a comment. Unknown sections, tools and placeholders are errors, so a typo fails when the swarm starts rather than silently.

| Section                                                      | Used for                                                                                                              |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `team`                                                       | Every member's prompt: who it is, the team, its workspace, the shared branch, and how the team works                  |
| `board`                                                      | Every member's prompt: how to use the board tools                                                                     |
| `role: coordinator`, `role: worker`, `role: verifier`        | The role's part of the prompt. The coordinator gets its prompt when the swarm starts                                  |
| `wake`                                                       | Sent with the post numbers each time a post wakes a member                                                            |
| `wake: coordinator`                                          | Sent after the board posts that wake the coordinator: the finish rule (`{{finish}}`) and what to do next              |
| `keep-going`                                                 | Sent to the coordinator when every member is parked and time is left (policy `keepGoing`)                             |
| `time-warning`                                               | Posted to everyone `warnMinutes` before a timed run ends (policy `timeLimitMinutes`)                                  |
| `final`                                                      | Posted to everyone when a timed run ends; members then get `finalMinutes` to land work                                |
| `tool: post_message`, `tool: read_board`, `tool: swarm_wait` | The tool's description; optional `### snippet` (its line in the tool list) and `### guidelines` (one bullet per line) |

Outside a git repository, members work in subfolders of their own, with no branches. Keeping each member to its folder is a guardrail against model mistakes, not a sandbox: write and edit calls outside the member's folder and its scratch folder are refused (best effort), but bash is not confined, and a path changed between the check and the write is not caught. There, a section's `(no git)` variant, such as `## team (no git)`, replaces the section; the bundled file has one for each section that mentions branches or commits. A project that overrides a section for git repositories can override its variant the same way.

A member's prompt is `team`, `board` and its `role:` section, in that order, appended to Pi's system prompt. Tool sections apply to members' tools; the coordinator's tools keep their built-in text.

Placeholders, written `{{name}}`:

| Placeholder                          | Value                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `id`, `role`, `brief`                | The member, its role and its brief                                                             |
| `n`, `others`, `example`             | Team size (coordinator included), the other members as `@id (role)`, and one other member's id |
| `goal`                               | The swarm's goal                                                                               |
| `workspace`                          | Where the member works, generated from its workspace kind                                      |
| `branch`, `own_branch`               | The run's shared branch, and the member's own worktree branch                                  |
| `coordinator`, `verifier`, `workers` | Those members' ids (`workers` as `@a, @b`)                                                     |
| `minutes`                            | Minutes left, in `time-warning`                                                                |
| `finish`                             | The coordinator's rule for `swarm_finish` (see below)                                          |
| `finish_now`                         | What the coordinator does on a sign-off: finish now, or in a timed run not yet (see below)     |

## Board rules

The board's limits live in the policy (`.pi/swarm.json`) next to the run's timing, so the same SWARM.md can be tried under different rules:

```json
{
	"board": { "maxLen": 4000, "minPostGapS": 5, "maxPosts": 40, "wake": ["mention", "thread", "channel"] },
	"timeLimitMinutes": 60,
	"warnMinutes": 10,
	"finalMinutes": 3,
	"keepGoing": true
}
```

With `timeLimitMinutes`, the work is not done while time remains. The coordinator's prompt states the minutes left (`{{finish}}`), and so do the board posts that wake it, with `wake: coordinator`; before the last `warnMinutes`, its `{{finish_now}}` says not to finish on a sign-off yet. `swarm_finish` is refused until the last `warnMinutes`: the refusal carries the `keep-going` section, and the same refusal twice in one coordinator turn ends the turn. The coordinator can finish earlier only by naming a blocker that stops all useful work (`swarm_finish`'s `blocker`); the blocker goes on the board and into `results.json` (`earlyFinish`). Without a time limit, `{{finish}}` is the old rule: finish once the verifier has signed off.

In any run, `swarm_finish` is also refused while the work is not done: while a member's turn is in progress, while no member commit is on the team branch, or until the verifier has signed off with a `result` post to @coordinator naming the branch's latest commit (its SHA). In subfolder mode it is refused while a worker's folder is empty or it has not handed off (a `result`, or a post to the verifier), or until the verifier has signed off with a `result` post to @coordinator after the last handoff; an edit to the workers' folders after the sign-off undoes it. The refusal lists what is missing. The same refusal twice in one coordinator turn ends the turn, and the coordinator is woken when every member has ended its turn. A `blocker` overrides these checks too, and `earlyFinish.unmet` records what was missing. Only one `swarm_finish` is accepted. It gives members' turns in progress up to 10 seconds to end before it stops them.

`post_message` refuses a post over `maxLen`, a second post within `minPostGapS` seconds, or a post past `maxPosts`. It returns a tool error that says what to do, for example `Post not sent: wait 3s; the board allows one post every 5s per member.` `wake` sets who a post wakes: `mention` (the default) wakes the members it @mentions, `thread` also wakes everyone in the thread of the post it replies to (`ref`), and `channel` wakes every member.

## Measuring it

Loubna's aops-math runs found that tool presentation alone moved the score from 71 to 78: one runtime's board-tool descriptions left many agents silent. So `results.json` counts each member's posts and `read_board` calls and lists the members that never posted (`silent`). To A/B prompts or tool presentation, point `$PI_SWARM_MD` at a variant, or at a variant plus a file with only `tool:` sections, and compare those counts and the task's score.
