import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
for (const failure of [null, "init", "auth", "host", "protocol"])
	test("transport verification " + (failure || "success"), async () => {
		let release;
		const gate = new Promise((r) => (release = r));
		const requests = [];
		const messages = [];
		class CurlTransport {
			constructor(options) {
				assert.equal(options.proxy, "socks5h://fixture:secret@proxy.test:1080");
				if (failure === "protocol") throw new Error("unsupported secret");
			}
			async init() {
				await gate;
				if (failure === "init") throw new Error("init secret");
			}
			async request(...args) {
				requests.push(args);
				if (failure === "auth") throw new Error("secret error code 67");
				if (failure === "host") throw new Error("secret error code 5");
				return {
					status: 200,
					body: new TextEncoder().encode('{"ip":"203.0.113.9"}').buffer,
				};
			}
		}
		const context = vm.createContext({
			self: {},
			CurlTransport,
			console: {},
			URL,
			Response,
			ReadableStream,
			ArrayBuffer,
			Error,
		});
		vm.runInContext(
			readFileSync("public/proxy-transport-worker.js", "utf8").replace(
				/^import.*\n/gm,
				""
			),
			context
		);
		const port = { start() {}, postMessage: (m) => messages.push(m) };
		context.self.onconnect({ ports: [port] });
		await port.onmessage({
			data: {
				configure: { proxy: "socks5h://fixture:secret@proxy.test:1080" },
			},
		});
		if (failure !== "protocol") assert.equal(messages.length, 0);
		release();
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(messages[0].state, failure ? "failed" : "ready");
		assert.ok(!JSON.stringify(messages).includes("secret"));
		if (!failure) {
			assert.equal(messages[0].ip, "203.0.113.9");
			assert.equal(requests[0][0].hostname, "api.ipify.org");
		}
		if (failure === "auth")
			assert.match(messages[0].message, /authentication failed/);
		if (failure === "host")
			assert.match(messages[0].message, /hostname could not be resolved/);
	});
