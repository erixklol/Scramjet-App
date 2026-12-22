import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
import { test } from "node:test";

// Just enough IndexedDB for the one record the worker keeps.
function fakeIndexedDB(records) {
	const later = (target, event, result) => {
		target.result = result;
		queueMicrotask(() => target[event]?.());
		return target;
	};
	return {
		open: () =>
			later({}, "onsuccess", {
				close() {},
				transaction: () =>
					later(
						{
							objectStore: () => ({
								get: (key) => ({ result: records[key] }),
								put: (value, key) => {
									records[key] = value;
									return {};
								},
							}),
						},
						"oncomplete"
					),
			}),
	};
}

function startWorker(records, worker, fetch) {
	const handlers = {};
	class ScramjetServiceWorker {
		client = { worker };
		cookieStore = {
			cookies: {},
			dump() {
				return JSON.stringify(this.cookies);
			},
		};
		async loadConfig() {}
		route() {
			return true;
		}
		fetch() {
			return fetch(this.cookieStore);
		}
	}
	vm.runInNewContext(readFileSync("public/sw.js", "utf8"), {
		importScripts() {},
		indexedDB: fakeIndexedDB(records),
		$scramjetLoadWorker: () => ({ ScramjetServiceWorker }),
		self: { addEventListener: (type, run) => (handlers[type] = run) },
	});
	return async () => {
		const background = [];
		const response = await new Promise((resolve) =>
			handlers.fetch({
				respondWith: resolve,
				waitUntil: (work) => background.push(work),
			})
		);
		await Promise.all(background);
		return response;
	};
}

test("service worker replaces a BareMux port that was rejected at startup", async () => {
	const worker = {
		port: Promise.reject(new Error("no windows yet")),
		created: 0,
		createChannel() {
			this.created++;
			this.port = Promise.resolve("live port");
		},
	};
	const request = startWorker({}, worker, () => worker.port);
	assert.equal(await request(), "live port");
	assert.equal(await request(), "live port");
	assert.equal(worker.created, 1);
});

test("cookies survive the browser stopping an idle service worker", async () => {
	const records = {};
	const worker = { port: Promise.resolve() };
	await startWorker(records, worker, (store) => {
		store.cookies.session = { name: "session", value: "mock" };
	})();
	const seen = await startWorker(records, worker, (store) => store.dump())();
	assert.deepEqual(JSON.parse(seen), {
		session: { name: "session", value: "mock" },
	});
});
