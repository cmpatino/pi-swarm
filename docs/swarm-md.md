# SWARM.md and settings

SWARM.md is the prompt layer of a swarm. Its sections make up each member's prompt, the messages that wake a member or the coordinator, the run's keep-going, time-warning and final messages, and the descriptions of the board tools. The extension ships a default for coding work, [src/prompts/SWARM.md](../src/prompts/SWARM.md).

## Where it comes from

A project overrides the default the way it adds an AGENTS.md:

1. `$PI_SWARM_MD`: one or more files separated by `:`, laid over each other in order;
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

Outside a git repository, members work in subfolders of their own, with no branches. Keeping each member to its folder is a guardrail against model mistakes, not a sandbox: write and edit calls outside the member's folder and its scratch folder (`$TMPDIR`) are refused, and so are bash commands that `cd` or write outside them, as far as the command's own words show (a script or program bash runs is not checked), and a path changed between the check and the write is not caught. In a git repository, each member's git is also pinned to its own worktree (`GIT_DIR` and `GIT_WORK_TREE`; a `git` wrapper first on the member's `PATH` lifts the pin inside a submodule or other repository nested in its worktree or scratch folder). Git commands that put a member's checkout on any branch but its own, create, reset or delete the team branch, a teammate's branch or one outside `swarm/<run-id>/`, push anything but a fast-forward to the team branch, write the shared config (`git config`, remotes, upstreams, submodule init), use the stash or change worktrees are refused. The verifier's checkout stays detached: each time it is woken, or swarm_wait hands it new posts within a turn, the controller moves it to the team branch's latest commit and says which commit that is. At the end of a run, a change to your own checkout (its branch, commit, files, index or config, or other local branches and tags) is reported on the board. There, a section's `(no git)` variant, such as `## team (no git)`, replaces the section; the bundled file has one for each section that mentions branches or commits. A project that overrides a section for git repositories can override its variant the same way.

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

## Settings

Put settings in `.pi/swarm.json` in your project, or in `~/.pi/agent/swarm.json` for every project; the project's file wins. For example:

```json
{
	"maxActiveTurns": 4,
	"budgetUsd": 2,
	"board": { "maxLen": 4000, "minPostGapS": 5, "maxPosts": 40, "wake": ["mention"] },
	"timeLimitMinutes": 60,
	"warnMinutes": 10,
	"finalMinutes": 3,
	"keepGoing": true
}
```

| Setting                                           | Default           | Does                                                                                                             |
| ------------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| `maxActiveTurns`                                  | 2                 | Member turns in flight at once, the coordinator's included; other wakes queue                                    |
| `budgetUsd`                                       | none              | No new turn starts once the spend so far, plus a reserve for each turn in flight, would reach it                 |
| `merge`                                           | `user`            | `user`: the coordinator proposes the merge and you run it. `coordinator`: it merges after you approve            |
| `userPosts`                                       | `via-coordinator` | `via-coordinator`: you talk to the coordinator, which relays. `direct`: the board also lets you post             |
| `stallTriage`                                     | `shortcut`        | On a stall, show an alert and `alt+t` (`shortcut`), or open triage (`auto-open`)                                 |
| `board`                                           | `wake: mention`   | Post limits that `post_message` enforces, and who a post wakes (below)                                           |
| `timeLimitMinutes`, `warnMinutes`, `finalMinutes` | none, 10, 3       | A timed run warns everyone `warnMinutes` before the end, then sends a final round and stops after `finalMinutes` |
| `keepGoing`                                       | false             | Sends the coordinator back to work when every member is parked and time is left                                  |

`swarm_finish` is refused until the work is done: no member's turn is in progress, the workers have landed work (commits on the team branch, or files in each worker's folder outside git), and the verifier has signed off on the latest of it with a `result` post to @coordinator (in git, naming the branch's latest commit, posted while the verifier's checkout was at it, with its last bash command run there too: the controller records both with each sign-off, and a checkout the controller moved after the verifier's last command does not count as tested). Outside git, a sign-off counts when the verifier's own folder holds every worker's files, unchanged (content and execute bits) and at the same paths, they were all there unchanged both before its last bash command started and after it ended (so files copied in by that command are not counted as tested; its own files, such as test output, do not matter), and the workers' files have not changed since; two workers with different files at one path cannot be signed off, and generated files such as `__pycache__` do not count. Who handed off to whom does not matter. The refusal lists what is missing. In a timed run it is also refused before the last `warnMinutes`, and the coordinator's prompt and wake messages (`{{finish}}`, `{{finish_now}}`) state the minutes left. The coordinator can finish early only by naming a blocker (`swarm_finish`'s `blocker`), which goes on the board. A run that cannot go on ends by itself, as `stopped`, and says why, what a finish still lacks, the budget left and what you can do: when the budget has no room for another member turn and no member is mid-turn (once the coordinator is idle, or at its next post or refused `swarm_finish`), when no worker or verifier is running, or after `swarm_finish` is refused three times in a row with no member posting or landing anything in between. When `swarm_finish` was refused and then every member stopped with no wake pending, the monitor (on its next round) wakes whoever can act on what the refusal lacked, with its reason: the members it names, or the coordinator once members have acted since. With `keepGoing`, no keep-going message is sent while this is pending. It sends at most two such wakes in a run, never the same one twice with nothing changed, and ends the run the next time it finds it stuck. The coordinator's turn also ends after its fifth post (or refused attempt) in a turn with no member posting, since members read posts only once its turn ends, and when it has no posts left. Waiting is bounded too: a `read_board` that returns an empty page, or the same page it already read in this turn with nothing posted since (the page is still returned; paging through history is not a wait), or a bash command that runs `sleep` (by the commands it runs, not its text; refused while a swarm runs), is a wait, and the third wait in a turn ends it. Once a turn ends this way, every later tool call in it is refused; a reply that still has calls Pi ran or refused on its own (malformed arguments, say) aborts the turn. Messages you queued meanwhile are kept: Pi's abort puts them back in the editor, and pi-swarm takes them out again and sends them once the turn has settled.

`post_message` refuses a post over `maxLen`, a second post within `minPostGapS` seconds, or a post past `maxPosts`. It returns a tool error that says what to do, for example `Post not sent: wait 3s; the board allows one post every 5s per member.` `wake` sets who a post wakes: `mention` (the default) wakes the members it @mentions, `thread` also wakes everyone in the thread of the post it replies to (`ref`), and `channel` wakes every member.
