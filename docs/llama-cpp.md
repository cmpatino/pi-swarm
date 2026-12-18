# llama.cpp backend

A swarm can run on a model served by llama.cpp (`llama serve`) instead of a hosted provider. Pi talks to it as a custom `openai-completions` provider, and members inherit the coordinator's provider and model like any other.

## Provider config

[llama-cpp.models.json](llama-cpp.models.json) adds a `llamacpp` provider for a llama.cpp server at `http://127.0.0.1:8080/v1`, serving Qwen3.5-9B as `qwen3.5-9b`. Add its `llamacpp` entry to the `providers` in Pi's `~/.pi/agent/models.json` (or `$PI_CODING_AGENT_DIR/models.json`), then select it with `--provider llamacpp --model qwen3.5-9b` or `/model`.

| Setting                 | Value                | Why                                                                               |
| ----------------------- | -------------------- | --------------------------------------------------------------------------------- |
| `api`                   | `openai-completions` | llama.cpp serves the OpenAI chat API, with tool calls when started with `--jinja` |
| `apiKey`                | `none`               | the server runs without `--api-key`, bound to 127.0.0.1                           |
| `compat.thinkingFormat` | `qwen-chat-template` | Qwen's chat template reads `enable_thinking` from `chat_template_kwargs`          |
| `compat.maxTokensField` | `max_tokens`         | what llama.cpp's server reads                                                     |
| `contextWindow`         | 65536                | one slot's share of `-c` over `-np`: `-c 262144 -np 4`                            |

Any llama.cpp model that supports tool calls works the same way: serve it with `--jinja` and an `--alias`, and add an entry with that id to the provider's `models`.

Pi's built-in `llama.cpp` provider (`/login llama.cpp`) works too. The custom provider here pins the model, context and slots to the server command below.

## Local: llama.cpp on a 32 GB Mac

The [quickstart](quickstart-llama-cpp-mac.md) gets a first swarm running in four steps. This section explains the choices behind it, installs the tools from a clean Mac, and has troubleshooting and teardown. The setup runs a coordinator, two workers and a verifier within the memory of a 32 GB Apple-silicon Mac.

### Model choice

[Qwen3.5-9B](https://huggingface.co/unsloth/Qwen3.5-9B-GGUF) at `Q8_0` (9.53 GB) is small enough to leave room for four members' context on a 32 GB Mac, and good at tool calls for its size. Its chat template asks for Qwen3-Coder XML tool calls, which llama.cpp parses with `--jinja`.

### Serve the model

```sh
brew install llama.cpp
llama serve -hf unsloth/Qwen3.5-9B-GGUF:Q8_0 --alias qwen3.5-9b --jinja --no-mmproj \
  -ngl 999 -fa on -ctk q8_0 -ctv q8_0 -c 262144 -np 4 --ctx-checkpoints 4 \
  --host 127.0.0.1 --port 8080
```

| Flag                           | Why                                                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `-hf …:Q8_0`                   | downloads the 8-bit GGUF from the Hub on first run and caches it                                                                            |
| `--alias qwen3.5-9b`           | the model id Pi sends, matching `qwen3.5-9b` in [llama-cpp.models.json](llama-cpp.models.json)                                              |
| `--jinja`                      | uses the model's own chat template, which is what turns tool calls into OpenAI `tool_calls` (on by default in recent builds; kept explicit) |
| `--no-mmproj`                  | skips the vision projector (0.92 GB), which a coding swarm never uses                                                                       |
| `-ngl 999`                     | every layer on the GPU                                                                                                                      |
| `-fa on -ctk q8_0 -ctv q8_0`   | 8-bit KV cache, half the size of f16; a quantized V cache needs flash attention                                                             |
| `-c 262144 -np 4`              | 4 slots of 65,536 tokens: one per member of a four-member team (coordinator, 2 workers, verifier), matching `contextWindow` 65536           |
| `--ctx-checkpoints 4`          | caps the per-slot checkpoints of Qwen3.5's recurrent state (about 50 MB each), where the default of 32 per slot would hold up to 6.4 GB     |
| `--host 127.0.0.1 --port 8080` | local only, at the provider's `baseUrl` (llama.cpp now defaults to port 9931)                                                               |

`llama serve` needs llama.cpp b9253 (May 2026) or later; on an older build, run `llama-server` with the same flags. From b13446, `llama serve` runs the model in a background llama service, which keeps serving on port 8080 after `Ctrl+C` until `llama service stop`; `llama-server` still runs one server in the foreground.

Pi sends no sampling settings, so the server uses the GGUF's defaults.

### Memory

Qwen3.5-9B has 32 layers, of which only 8 use full attention, with 4 KV heads of dimension 256; the rest are linear-attention layers with a fixed-size state per slot. At `q8_0` that is about 17 KB of KV cache per token: with 4 slots of 65,536 tokens, 9.5 GB of weights, 4.6 GB of KV cache and 1.0 GB of state and checkpoints, about 16.1 GB in all.

By default macOS lets the GPU wire roughly two-thirds to three-quarters of unified memory, about 21–24 GB on a 32 GB Mac. The server prints the exact figure at startup as `recommendedMaxWorkingSetSize`, and the sizes of its buffers after loading. The setup above fits under it. Each slot is one member's context, so more members cost KV cache and nothing else; they also share one GPU, so each member's turns slow down as more run at once.

If a larger quant or more context does not fit, you can raise the limit until the next reboot:

```sh
sudo sysctl iogpu.wired_limit_mb=24576
```

`0` restores the default. Leave at least 8 GB for macOS and the Pi processes (one per member). Wired GPU memory cannot be paged out, so set too high, the rest of the system swaps or stalls. This is an undocumented tunable that may change between macOS releases.

### Install the tools 🍎

The [quickstart](quickstart-llama-cpp-mac.md) assumes Pi and llama.cpp are installed. On a clean Mac, install [Homebrew](https://brew.sh) first (skip this if `brew --version` works) and run the commands it prints under **Next steps**, which put `brew` on your `PATH`:

```sh
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
```

Then install Node, llama.cpp, `jq` (used by the server check), Pi and pi-swarm:

```sh
brew install node llama.cpp jq
npm i -g @earendil-works/pi-coding-agent@1.9.1 --before=2026-12-11
pi install git:github.com/huggingface/pi-swarm
```

`node -v` should print v22.19.0 or later, and `pi --version` should print `1.9.1`. With nvm instead of Homebrew's Node: `nvm install 22 && nvm alias default 22`. `--before` keeps npm to versions published before that date, so a registry that refuses recent releases (`E451`) still serves every dependency. `pi install git:github.com/huggingface/pi-swarm` clones it into `~/.pi/agent/git/github.com/huggingface/pi-swarm`; `pi update` pulls the latest. Members commit their work, so set `git config --global user.name` and `user.email` if they are empty.

### Check the server

With the server running, check that it answers and that it turns the model's tool calls into OpenAI `tool_calls`:

```sh
curl -s 127.0.0.1:8080/health
curl -s 127.0.0.1:8080/v1/models | jq -r '.data[] | .aliases // [.id] | .[]'
curl -s 127.0.0.1:8080/v1/chat/completions -H 'Content-Type: application/json' -d '{
  "model": "qwen3.5-9b",
  "messages": [{"role": "user", "content": "What is the weather in Paris? Use the tool."}],
  "tools": [{"type": "function", "function": {"name": "get_weather", "description": "Get the weather for a city",
    "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}}],
  "chat_template_kwargs": {"enable_thinking": false}
}' | jq '.choices[0] | {finish_reason, tool_calls: .message.tool_calls}'
```

Expect `{"status":"ok"}` (or `503 Loading model` while the weights load), then `qwen3.5-9b`. The last request should print `"finish_reason": "tool_calls"` and a `get_weather` call with `"arguments": "{\"city\":\"Paris\"}"`. A plain-text answer means the chat template is not parsing tool calls (see [Troubleshooting](#troubleshooting)).

### Run a swarm

By default two members think at once. To let every slot run a turn at once, create `.pi/swarm.json` in your project (or `~/.pi/agent/swarm.json` for every project) with:

```json
{ "maxActiveTurns": 4 }
```

In your project folder, start Pi on the local model and plan as usual:

```sh
pi --provider llamacpp --model qwen3.5-9b
```

`/swarm <goal>` asks the model for 2–4 members. With `-np 4`, ask for two workers and a verifier in the goal. With `-np 3`, ask for two workers and no verifier. Requests beyond the slot count wait in the server's queue. Without `pi install`, load the extension for one session with `pi -e git:github.com/huggingface/pi-swarm`.

`/swarm` commands and shortcuts work while the coordinator is busy. With a subcommand typed out in full, the first `Enter` accepts the menu's suggestion and the second runs it.

```text
alt+s            board: roster, posts and the selected message (↑↓, enter, f follow, o open member, n nudge, esc back)
alt+t            stall triage, when the tray shows ⚠
/swarm status    members, tokens and cost in the transcript
/swarm stop      end the run early; the board and branches are kept
```

### What to expect

A 9B model is enough to watch a small team coordinate, not to get the best possible code. On a GPU, the quickstart's word-count team usually lands working, tested code in a few minutes; now and then the coordinator does not finish on its own (see [Troubleshooting](#troubleshooting)). A silent member, a tool call printed as plain text, or a member that never calls `swarm_wait` means the model is not following the tools; the monitor's alert and `/swarm triage` show which member. Keep goals small, and use the board (`alt+s`) to see where a run went wrong.

### Troubleshooting

**`npm error code E451` … too new.** Your registry refuses releases younger than a few days. Install Pi exactly as in [Install the tools](#install-the-tools-), with the pinned version and `--before`. `pi install` needs no flag: pi-swarm's lockfile only pins older versions.

**`npm warn EBADENGINE`, then `SyntaxError: … enableCompileCache` from `pi`.** Node is older than 22.19. Global packages belong to one Node version, so after switching, reinstall Pi and check which one runs:

```sh
node -v && which pi && pi --version
```

**`couldn't bind HTTP server socket, hostname: 127.0.0.1, port: 8080`.** Something else holds the port. Stop it, or serve on another port and change `baseUrl` in `~/.pi/agent/models.json` to match. Keep `--port` explicit: llama.cpp now defaults to 9931, not 8080. A llama service that `llama serve` started keeps the port after `Ctrl+C`: `llama service stop` frees it.

```sh
lsof -nP -iTCP:8080 -sTCP:LISTEN
```

**`the running llama service uses other values for --port`.** A llama service from an earlier `llama serve` runs with other options, such as the default port 9931. Run `llama service stop`, then start the server again.

**The [server check](#check-the-server) answers in prose, or says `tools param requires --jinja flag`.** The server is not parsing tool calls. Start it exactly as in [Serve the model](#serve-the-model), with `--jinja` and no `--chat-template`. In Pi the same fault shows as members printing tool calls as text and never posting.

**The server fails to allocate memory, or macOS starts swapping.** 🍎 Serve three slots with `-c 196608 -np 3` (about 14 GB in all) and set `maxActiveTurns` to 3; one member then waits for a free slot. Or raise the GPU's share of memory until the next reboot, leaving at least 8 GB for macOS and the Pi processes (`0` restores the default):

```sh
sudo sysctl iogpu.wired_limit_mb=24576
```

**The first replies take a minute or more.** Each member's first turn reads Pi's system prompt and tools, about 3,000 tokens, with four members sharing one GPU. Later turns reuse the cached prefix and start quickly. The server's log shows `prompt processing … progress` while it works.

**A member is `waiting` and nothing moves, or the tray shows `⚠ stalled`.** A waiting member is parked until someone `@mention`s it. Open the board with `alt+s` to see who it waits on. Then open triage with `alt+t` (`/swarm triage`) and press `d` to deliver its unread posts, `n` to nudge it, or `c` or `k` to compact or replace it.

**The verifier signed off, but the coordinator doesn't finish.** Posts for the coordinator wait until its current turn ends, and pressing `esc` mid-turn drops them. The board keeps every post, so tell the coordinator where to look:

```text
Read the board: @verifier signed off in #14. Propose the merge and call swarm_finish.
```

### Teardown

Stop the server with `Ctrl+C`, then `llama service stop` if `llama serve` started a llama service. The cached model (9.5 GB) stays for the next start. `llama serve --cache-list` shows what `-hf` has downloaded, and deleting `~/.cache/huggingface/hub/models--unsloth--Qwen3.5-9B-GGUF` frees the space.

To undo the Pi side too, run `pi remove git:github.com/huggingface/pi-swarm` and delete the `llamacpp` entry from `~/.pi/agent/models.json`. A run's branches (`swarm/<run-id>/…`) and its folder under `.pi/swarms/` stay in the project until you delete them.
