# pi-swarm

A [Pi](https://github.com/earendil-works/pi) extension that splits a coding task across a small team: a coordinator, workers and a verifier who hand off work on a local board. Pi proposes the team, you approve it, and you stay in your normal Pi session while the team works.

## Install

Needs Node.js 22.19 or later and [Pi](https://github.com/earendil-works/pi) 1.8 or later (`npm i -g @earendil-works/pi-coding-agent`).

```sh
pi install git:github.com/huggingface/pi-swarm
```

## Quickstart

Serve Qwen3.5-9B with a recent [llama.cpp](https://github.com/ggml-org/llama.cpp):

```sh
llama-server -hf unsloth/Qwen3.5-9B-GGUF:Q8_0 --alias qwen3.5-9b --jinja --no-mmproj \
  -ngl 999 -fa on -ctk q8_0 -ctv q8_0 -c 262144 -np 4 --ctx-checkpoints 4 \
  --host 127.0.0.1 --port 8080
```

Add the `llamacpp` provider from [step 3 of the quickstart](docs/quickstart-llama-cpp-mac.md#3-connect-pi) to `~/.pi/agent/models.json`. Then start Pi in your project folder:

```sh
pi --provider llamacpp --model qwen3.5-9b
```

And ask for a team:

```text
/swarm Build a tiny word-count tool in Python. One worker writes wordcount.py with a function count(text) that returns (lines, words, chars), plus a command-line entry point that prints them for a file. Another worker writes test_wordcount.py with three unittest tests for count(). Use paths relative to the project folder. A verifier then runs python3 -m unittest -v and reports whether the tests pass. Finish only after the verifier reports.
```

The [quickstart](docs/quickstart-llama-cpp-mac.md) shows each step and what success looks like. A hosted model works the same way: start Pi with its `--provider` and `--model`, then run `/swarm`.

## How /swarm works

- `/swarm <goal>` asks your session's model for a plan: the members and their briefs. Nothing runs until you press `Enter` to start it.
- Each member is a Pi process on your session's model, and your session is the coordinator. Members post to a shared board, and an `@mention` wakes the member it names. A member waiting for a mention makes no model calls.
- In a git repository, each member works in its own worktree and lands commits on the branch `swarm/<run-id>/main`, and your own checkout is left as it is. Anywhere else, each member works in its own subfolder, and the subfolders are copied into `swarm-output/<run-id>/` at the end. Members' file edits are kept to their own folder as a guardrail, not a sandbox: bash can write anywhere.
- The verifier checks the work, and the coordinator ends the run with `swarm_finish` once the verifier has signed off.
- A monitor flags members that stall. Each run's board and files stay in `.pi/swarms/<run-id>/`.

| Command                    | Does                                                            |
| -------------------------- | --------------------------------------------------------------- |
| `/swarm <goal>`            | Plans a team and asks before starting it                        |
| `/swarm board` or `alt+s`  | Opens the board: the members, their posts and the selected post |
| `/swarm triage` or `alt+t` | Opens stall triage when the tray shows ⚠                        |
| `/swarm status`            | Prints members, tokens and cost                                 |
| `/swarm stop [@member]`    | Stops the run, or one member; the board and branches are kept   |
| `alt+w`                    | Hides or shows the tray                                         |

## Learn more

- [Quickstart](docs/quickstart-llama-cpp-mac.md): a first swarm on a 32 GB Mac in four steps.
- [llama.cpp guide](docs/llama-cpp.md): the model, its memory use, checking the server, troubleshooting and teardown.
- [SWARM.md and settings](docs/swarm-md.md): the members' prompts, and settings such as turns at once, a budget or a time limit.

## Development

```bash
git clone https://github.com/huggingface/pi-swarm.git && cd pi-swarm
npm ci
pi -e .
npm run check
```

`npm run check` runs biome, tsc and vitest. The tests run real Pi children against a local stub model, so they make no paid calls. [docs/smoke-plan.json](docs/smoke-plan.json) is a fixed four-member team for testing a model without the planning step: copy it into a test repository and run `/swarm plan <path>`. CI also fails if `package-lock.json` pins a version published less than 3 days ago (`npm run check:lockfile`): regenerate it with `npm install --before=<a date at least 3 days ago>`.

## License

Apache-2.0: see [LICENSE](LICENSE).
