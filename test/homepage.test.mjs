import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
import { test } from "node:test";
const html = readFileSync("public/index.html", "utf8");
test("Chess toolbar offers an optional direct link, not a proxy fallback", () => {
	assert.match(
		html,
		/class="chess-direct"\s+href="https:\/\/www\.chess\.com\/"\s+target="_blank"\s+rel="noopener noreferrer"/
	);
	const css = readFileSync("public/index.css", "utf8");
	assert.match(css, /\.chess-direct\s*\{\s*display:\s*none/);
	assert.match(
		css,
		/body\[data-chess="true"\] \.chess-direct\s*\{\s*display:\s*inline-flex/
	);
});
test("homepage preserves IDs, dependencies and attribution", () => {
	assert.ok(!html.includes('id="open-chess"'));
	for (const id of [
		"sj-form",
		"sj-address",
		"sj-search-engine",
		"sj-error",
		"sj-error-code",
	])
		assert.equal(html.split('id="' + id + '"').length - 1, 1);
	for (const path of [
		"/scram/scramjet.all.js",
		"/baremux/index.js",
		"register-sw.js",
		"search.js",
		"index.js",
		"credits.html",
	])
		assert.ok(html.includes(path));
	assert.ok(
		html.includes(
			"Gurt's Browser — Powered by Scramjet, developed by Mercury Workshop."
		)
	);
});
for (const [input, expected, route, mode, goFails = false] of [
	[
		"hello world",
		"https://www.google.com/search?q=hello%20world",
		"",
		"default",
	],
	["https://www.wikipedia.org/", "https://www.wikipedia.org/", "", "default"],
	["", "https://www.chess.com/", "?app=chess", "chess"],
	["", undefined, "?app=chess", "custom"],
	["", undefined, "?app=chess", "default"],
	["", "https://www.chess.com/", "?app=chess", "chess", true],
	["", "https://www.chess.com/", "?open=chess", "default"],
	["", "https://www.chess.com/", "?open=chess", "custom"],
	["", undefined, "?open=chess", "chess"],
	["", "https://www.chess.com/", "?open=chess&sticky=1", "custom"],
	["", undefined, "?sticky=1&open=other", "default"],
	["", undefined, "?open=https://evil.test/", "default"],
])
	test(
		"browser navigation: " +
			(route || input) +
			" via " +
			mode +
			(goFails ? " (frame error)" : ""),
		async () => {
			let submit,
				receive,
				reconnected = false,
				registered = false,
				transport,
				destination,
				appended;
			const elements = {
				"sj-form": {
					addEventListener: (name, fn) => {
						assert.equal(name, "submit");
						submit = fn;
					},
				},
				"sj-address": { value: input },
				"sj-search-engine": { value: "https://www.google.com/search?q=%s" },
				"sj-error": {},
				"sj-error-code": {},
				"proxy-settings": { open: true },
				"open-chess": { addEventListener() {} },
				"browser-home": { addEventListener() {} },
				"browser-back": { addEventListener() {} },
				"browser-forward": { addEventListener() {} },
				"browser-refresh": { addEventListener() {} },
			};
			const parent = { postMessage() {} };
			const context = vm.createContext({
				window: {
					parent,
					addEventListener: (name, fn) => {
						if (name === "message") receive = fn;
					},
				},
				clearInterval() {},
				setInterval() {},
				fetch: async (_url, options) => {
					assert.equal(
						options.headers.authorization,
						"Bearer cg_" + "a".repeat(64)
					);
					return {
						ok: true,
						json: async () => ({
							available: true,
							remaining: 15000000,
							limit: 15000000,
							resetAt: new Date().toISOString(),
						}),
					};
				},
				URL,
				URLSearchParams,
				initProxySettings: () => ({
					ready: Promise.resolve(),
					selectManagedChess: async () => mode === "chess",
					reconnectDefault: async () => {
						assert.equal(destination, undefined);
						reconnected = true;
					},
					getState: () => ({ mode, connectionState: "ready" }),
				}),
				document: {
					addEventListener() {},
					getElementById: (id) => elements[id],
					body: {
						dataset: {},
						appendChild: (frame) => {
							appended = frame;
						},
					},
				},
				location: { protocol: "https:", host: "browser.test", search: route },
				registerSW: async () => {
					registered = true;
				},
				$scramjetLoadController: () => ({
					ScramjetController: class {
						init() {}
						createFrame() {
							return {
								addEventListener() {},
								frame: {
									addEventListener() {},
									remove: () => {
										appended = undefined;
									},
								},
								go: (url) => {
									destination = url;
									if (goFails) throw new Error("frame could not open");
								},
							};
						}
					},
				}),
				BareMux: {
					BareMuxConnection: class {
						async getTransport() {
							return null;
						}
						async setTransport(...args) {
							transport = args;
						}
					},
				},
			});
			vm.runInContext(readFileSync("public/search.js", "utf8"), context);
			vm.runInContext(
				readFileSync("public/index.js", "utf8").replace(/^import.*\n/, ""),
				context
			);
			let prevented = false;
			if (route.includes("open=")) {
				await new Promise((resolve) => setTimeout(resolve, 0));
				assert.equal(reconnected, route === "?open=chess&sticky=1");
				if (!route.startsWith("?open=chess")) {
					assert.equal(registered, false);
					assert.equal(destination, undefined);
					return;
				}
			} else if (route) {
				assert.equal(destination, undefined);
				const data = { type: "gurts-chess-key", key: "cg_" + "a".repeat(64) };
				await receive({ origin: "https://evil.test", source: parent, data });
				assert.equal(destination, undefined);
				await receive({
					origin: "https://gurtsgames.lovable.app",
					source: parent,
					data,
				});
				await new Promise((resolve) => setTimeout(resolve, 0));
			} else
				await submit({
					preventDefault() {
						prevented = true;
					},
				});
			assert.ok((route || prevented) && registered);
			assert.equal(destination, expected);
			assert.equal(appended?.id, expected && !goFails ? "sj-frame" : undefined);
			if (goFails)
				assert.match(elements["sj-error"].textContent, /could not open/);
			assert.equal(elements["proxy-settings"].open, !expected);
			assert.equal(transport, undefined);
		}
	);

test("Chess retries after a failed access check and stops only when the key is refused", async () => {
	const replies = [503, 200, 503, 401];
	const messages = [];
	const elements = {};
	const parent = { postMessage: (message) => messages.push(message) };
	let receive,
		poll,
		opened = 0,
		removed = 0;
	const element = (id) =>
		(elements[id] ||= { addEventListener() {}, textContent: "" });
	const context = vm.createContext({
		window: { parent, addEventListener: (_name, fn) => (receive = fn) },
		setInterval: (fn) => (poll = fn),
		clearInterval: () => (poll = undefined),
		fetch: async () => {
			const status = replies.shift();
			return {
				status,
				ok: status === 200,
				json: async () => ({ available: true }),
			};
		},
		URLSearchParams,
		initProxySettings: () => ({
			ready: Promise.resolve(),
			selectManagedChess: async () => true,
			getState: () => ({ mode: "chess", connectionState: "ready" }),
		}),
		document: {
			addEventListener() {},
			getElementById: (id) =>
				id === "sj-frame"
					? opened
						? { remove: () => removed++ }
						: null
					: element(id),
			body: { dataset: {}, appendChild() {} },
		},
		location: { search: "?app=chess" },
		registerSW: async () => {},
		$scramjetLoadController: () => ({
			ScramjetController: class {
				init() {}
				createFrame() {
					return {
						addEventListener() {},
						frame: { addEventListener() {}, remove() {} },
						go: () => opened++,
					};
				}
			},
		}),
		BareMux: { BareMuxConnection: class {} },
	});
	vm.runInContext(
		readFileSync("public/index.js", "utf8").replace(/^import.*\n/, ""),
		context
	);
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	await receive({
		origin: "https://gurtsgames.lovable.app",
		source: parent,
		data: { type: "gurts-chess-key", key: "cg_" + "a".repeat(64) },
	});
	assert.match(elements["sj-error"].textContent, /Retrying/);
	assert.equal(opened, 0);
	poll();
	await settle();
	assert.equal(opened, 1);
	poll();
	await settle();
	assert.equal(removed, 0);
	assert.ok(!messages.some((message) => message.authorized === false));
	poll();
	await settle();
	assert.equal(removed, 1);
	assert.equal(messages.at(-1).authorized, false);
	assert.equal(poll, undefined);
});
