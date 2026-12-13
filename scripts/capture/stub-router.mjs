// A local stand-in for an OpenAI-compatible server such as llama-server: chat completions with
// scripted SSE replies. Used by the screenshot rig so Pi runs the quickstart's model id without a model.
// Usage: node stub-router.mjs <port> <script.json> <log.jsonl>
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";

const [port = "18931", scriptPath, logPath] = process.argv.slice(2);
// The script file is a queue: each request takes the first reply and writes back the rest,
// so a driver can queue replies while Pi runs.
const nextStep = () => {
	if (!scriptPath) return undefined;
	const script = JSON.parse(readFileSync(scriptPath, "utf8"));
	const step = script.shift();
	writeFileSync(scriptPath, JSON.stringify(script));
	return step;
};

http
	.createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const url = new URL(req.url ?? "/", "http://stub");
		if (logPath)
			appendFileSync(
				logPath,
				`${JSON.stringify({ method: req.method, path: url.pathname, model: safeModel(body) })}\n`,
			);
		if (!url.pathname.endsWith("/chat/completions")) {
			res.writeHead(404, { "content-type": "application/json" });
			return res.end("{}");
		}
		const step = nextStep() ?? { text: "(stub server: no scripted reply)" };
		const model = safeModel(body) ?? "stub";
		const id = `chatcmpl-${Math.random().toString(36).slice(2)}`;
		const send = (delta, finish = null, extra = {}) =>
			res.write(
				`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`,
			);
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		send({ role: "assistant", content: "" });
		for (const word of step.text?.match(/\S+\s*|\s+/g) ?? []) {
			send({ content: word });
			await new Promise((r) => setTimeout(r, 3));
		}
		if (step.hang) return; // leave the stream open, so Pi keeps showing "Working"
		send({}, "stop");
		res.write(
			`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model, choices: [], usage: { prompt_tokens: step.prompt ?? 5200, completion_tokens: step.completion ?? 120, total_tokens: (step.prompt ?? 5200) + (step.completion ?? 120) } })}\n\n`,
		);
		res.write("data: [DONE]\n\n");
		res.end();
	})
	.listen(Number(port), "127.0.0.1");

function safeModel(body) {
	try {
		return JSON.parse(body).model;
	} catch {
		return undefined;
	}
}
