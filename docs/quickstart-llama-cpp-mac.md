# Quickstart: a local swarm with llama.cpp

Run a small pi-swarm team on your own machine: a coordinator, two workers and a verifier, all on Qwen3.5-9B served by llama.cpp. This assumes [Pi](https://github.com/earendil-works/pi) 1.9 or later and a recent [llama.cpp](https://github.com/ggml-org/llama.cpp) are installed (`brew install llama.cpp` on a Mac). [More detail](#more-detail) covers the rest.

## 1. Install pi-swarm

```sh
pi install git:github.com/huggingface/pi-swarm
```

If you installed pi-swarm from a local clone before, remove that copy first: `pi list` shows its path, and `pi remove` takes it. Two copies register the same tools and conflict.

## 2. Start the server

In a terminal of its own:

```sh
llama serve -hf unsloth/Qwen3.5-9B-GGUF:Q8_0 --alias qwen3.5-9b --jinja --no-mmproj \
  -ngl 999 -fa on -ctk q8_0 -ctv q8_0 -c 262144 -np 4 --ctx-checkpoints 4 \
  --host 127.0.0.1 --port 8080
```

llama.cpp builds before b9253 have no `llama` command: run `llama-server` with the same flags. The first start downloads the model (9.5 GB). The server is ready when it prints `is ready on http://localhost:8080` (`listening on http://localhost:8080` from `llama-server` or a build before b13446). It serves 4 members at once, with 64k tokens of context each, in about 16 GB of memory.

## 3. Connect Pi

Create `~/.pi/agent/models.json` (Pi doesn't create it; it sits next to `settings.json`) with:

```json
{
	"providers": {
		"llamacpp": {
			"baseUrl": "http://127.0.0.1:8080/v1",
			"api": "openai-completions",
			"apiKey": "none",
			"compat": {
				"supportsDeveloperRole": false,
				"supportsReasoningEffort": false,
				"supportsUsageInStreaming": true,
				"maxTokensField": "max_tokens",
				"thinkingFormat": "qwen-chat-template"
			},
			"models": [{ "id": "qwen3.5-9b", "reasoning": true, "contextWindow": 65536, "maxTokens": 16384 }]
		}
	}
}
```

If the file already exists, add the `llamacpp` entry under its `providers` instead. Any llama.cpp model that supports tool calls works too: serve it with `--jinja` and an `--alias`, and add that id to `models`.

## 4. Run a swarm

Start Pi in your project folder on the model:

```sh
pi --provider llamacpp --model qwen3.5-9b
```

On its first start Pi shows a one-time Radius intro; press Escape to close it (Enter opens Radius sign-up). Then type:

```text
/swarm Build a tiny word-count tool in Python. One worker writes wordcount.py with a function count(text) that returns (lines, words, chars), plus a command-line entry point that prints them for a file. Another worker writes test_wordcount.py with three unittest tests for count(). Use paths relative to the project folder. A verifier then runs python3 -m unittest -v and reports whether the tests pass. Finish only after the verifier reports.
```

Press `Enter` to start the team Pi proposes. The tray above the editor shows each member working, and `alt+s` opens the board. When the verifier has reported, the coordinator finishes the run, and the tool and its tests are on the branch `swarm/<run-id>/main`. Your own checkout is left as it was.

This excerpt is from a run of this prompt on a GPU, which finished in 3.6 minutes. worker-1 has committed `wordcount.py` and worker-2 is writing the tests. The verifier then reports, and the team branch holds both commits:

```text
⬡ wordcount-tool  1m 30s · 12 posts · #12 verifier → worker-2 @worker-2 I verified wordcount.py (commit 7ae7506)
  ○ worker-1   waiting   ↑ 105k ↓ 2.1k       $0  ctx  6.5k  parked · Waiting for verification…
  ● worker-2   working   ↑    0 ↓    0       $0  ctx     0  woken
  ○ verifier   waiting   ↑  42k ↓  966       $0  ctx  4.7k  parked · waiting for @worker-2 to…

#17 verifier → coordinator, worker-2: @coordinator I verified @worker-2's test_wordcount.py (commit c54fb33). All 3 tests pass. The implementation is correct.

$ git log --oneline --all
c54fb33 Add test_wordcount.py with three unittest tests for count()
7ae7506 Add wordcount.py with count() function and CLI entry point
4f6621b init
```

## More detail

The [llama.cpp guide](llama-cpp.md#local-llamacpp-on-a-32-gb-mac) explains the model choice and memory use, and has the rest:

- [installing Homebrew, Node and Pi from a clean Mac](llama-cpp.md#install-the-tools-), including behind an npm mirror that refuses new releases;
- [checking the server](llama-cpp.md#check-the-server) and its tool calls with `curl`;
- why [Qwen3.5-9B](llama-cpp.md#model-choice), and what each server flag does;
- [what to expect](llama-cpp.md#what-to-expect) from a run;
- [troubleshooting](llama-cpp.md#troubleshooting) and [teardown](llama-cpp.md#teardown).
