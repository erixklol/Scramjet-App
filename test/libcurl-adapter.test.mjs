import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { adaptCurlTransport } from "../src/libcurl-adapter.js";

const source = readFileSync(
	"node_modules/@mercuryworkshop/libcurl-transport/dist/index.mjs",
	"utf8"
);

function fixture(bundle, ready = false) {
	const sessions = [];
	const events = new EventTarget();
	const libcurl = {
		ready,
		events,
		version: { lib: "fixture" },
		set_websocket() {},
		HTTPSession: class {
			constructor(options) {
				if (!libcurl.ready) throw new Error("wasm not loaded yet");
				sessions.push(options);
			}
		},
	};
	const context = vm.createContext({ URL, console: { log() {} }, libcurl });
	vm.runInContext(
		bundle
			.slice(bundle.lastIndexOf("var LibcurlClient = class"))
			.replace(/export \{[\s\S]*$/, "globalThis.Client = LibcurlClient;"),
		context
	);
	return { Client: context.Client, libcurl, events, sessions };
}

test("unpatched pinned libcurl class rejects before WASM is ready", async () => {
	const f = fixture(source);
	const client = new f.Client({ websocket: "wss://browser.test/wisp/" });
	await assert.rejects(client.init(), /wasm not loaded yet/);
	assert.equal(f.sessions.length, 0);
});

for (const proxy of [undefined, "http://fixture:secret@proxy.test:8080"])
	test(`patched ${proxy ? "custom" : "default"} waits for WASM before creating HTTPSession`, async () => {
		const f = fixture(adaptCurlTransport(source));
		const client = new f.Client({
			websocket: "wss://browser.test/wisp/",
			proxy,
		});
		const result = client.init();
		await Promise.resolve();
		assert.equal(f.sessions.length, 0);
		f.libcurl.ready = true;
		f.events.dispatchEvent(new Event("libcurl_load"));
		await result;
		assert.equal(client.ready, true);
		assert.equal(f.sessions.length, 1);
		assert.equal(f.sessions[0].proxy, proxy);
	});

test("patched class handles an already-ready runtime and a runtime abort", async () => {
	const patched = adaptCurlTransport(source);
	const warm = fixture(patched, true);
	await new warm.Client({ websocket: "wss://browser.test/wisp/" }).init();
	assert.equal(warm.sessions.length, 1);
	const cold = fixture(patched);
	const result = new cold.Client({
		websocket: "wss://browser.test/wisp/",
	}).init();
	cold.events.dispatchEvent(new Event("libcurl_abort"));
	await assert.rejects(result, /libcurl runtime initialization failed/);
	assert.equal(cold.sessions.length, 0);
});

test("adapter rejects an unexpected upstream bundle", () => {
	assert.throws(
		() => adaptCurlTransport("not the pinned source"),
		/compatibility changed/
	);
});
