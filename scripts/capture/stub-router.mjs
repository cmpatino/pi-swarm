// A local stand-in for an OpenAI-compatible server such as llama.cpp's server: chat completions with
// scripted SSE replies. Used by the screenshot rig so Pi runs the quickstart's model id without a model.
// Usage: node stub-router.mjs <port> <script.json> <log.jsonl>
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";

const [port = "18931", scriptPath, logPath] = process.argv.slice(2);
// The script file is a queue of steps, { text, hang?, prompt?, completion? } or { tool: { name,
// arguments } }. Each request takes the first step whose `when` text, if it has one, appears in the
// request body, and writes back the rest, so a driver can queue replies while Pi runs. `when` keeps
// the coordinator's replies from going to members, which share the server.
const nextStep = (body) => {
	if (!scriptPath) return undefined;
	const script = JSON.parse(readFileSync(scriptPath, "utf8"));
	const i = script.findIndex((s) => !s.when || body.includes(s.when));
	if (i < 0) return undefined;
	const [step] = script.splice(i, 1);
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
		const step = nextStep(body) ?? { text: "(stub server: no scripted reply)" };
		const model = safeModel(body) ?? "stub";
		const id = `chatcmpl-${Math.random().toString(36).slice(2)}`;
		const send = (delta, reason = null) =>
			res.write(
				`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`,
			);
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		send({ role: "assistant", content: "" });
		if (step.tool) {
			const call = { name: step.tool.name, arguments: JSON.stringify(step.tool.arguments) };
			send({ tool_calls: [{ index: 0, id: `call_${id.slice(9)}`, type: "function", function: call }] });
			send({}, "tool_calls");
			return finish(res, id, model, step);
		}
		for (const word of step.text?.match(/\S+\s*|\s+/g) ?? []) {
			send({ content: word });
			await new Promise((r) => setTimeout(r, 3));
		}
		if (step.hang) return; // leave the stream open, so Pi keeps showing "Working"
		send({}, "stop");
		finish(res, id, model, step);
	})
	.listen(Number(port), "127.0.0.1");

// The usage chunk and the end of the stream.
function finish(res, id, model, step) {
	const prompt = step.prompt ?? 5200;
	const completion = step.completion ?? 120;
	res.write(
		`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model, choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } })}\n\n`,
	);
	res.write("data: [DONE]\n\n");
	res.end();
}

function safeModel(body) {
	try {
		return JSON.parse(body).model;
	} catch {
		return undefined;
	}
}
