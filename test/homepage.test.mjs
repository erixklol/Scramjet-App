import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
import { test } from "node:test";
const html = readFileSync("public/index.html", "utf8");
test("homepage preserves IDs, dependencies and attribution", () => {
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
for (const [input, expected, route, mode] of [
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
])
	test("browser navigation: " + (route || input) + " via " + mode, async () => {
		let submit,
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
		};
		const context = vm.createContext({
			URL,
			URLSearchParams,
			initProxySettings: () => ({
				ready: Promise.resolve(),
				selectManagedChess: async () => mode === "chess",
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
							frame: {},
							go: (url) => {
								destination = url;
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
		if (route) await new Promise((resolve) => setTimeout(resolve, 0));
		else
			await submit({
				preventDefault() {
					prevented = true;
				},
			});
		assert.ok((route || prevented) && registered);
		assert.equal(destination, expected);
		assert.equal(appended?.id, expected ? "sj-frame" : undefined);
		assert.equal(elements["proxy-settings"].open, !expected);
		assert.equal(transport, undefined);
	});
