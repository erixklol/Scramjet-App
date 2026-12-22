import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
import { test } from "node:test";

test("service worker replaces a BareMux port that was rejected at startup", async () => {
	const handlers = {};
	const worker = {
		port: Promise.reject(new Error("no windows yet")),
		created: 0,
		createChannel() {
			this.created++;
			this.port = Promise.resolve("live port");
		},
	};
	class ScramjetServiceWorker {
		client = { worker };
		async loadConfig() {}
		route() {
			return true;
		}
		fetch() {
			return worker.port;
		}
	}
	vm.runInNewContext(readFileSync("public/sw.js", "utf8"), {
		importScripts() {},
		$scramjetLoadWorker: () => ({ ScramjetServiceWorker }),
		self: { addEventListener: (type, run) => (handlers[type] = run) },
	});
	const request = () =>
		new Promise((resolve) => handlers.fetch({ respondWith: resolve }));
	assert.equal(await request(), "live port");
	assert.equal(await request(), "live port");
	assert.equal(worker.created, 1);
});
