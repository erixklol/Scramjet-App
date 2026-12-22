import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
import { test } from "node:test";

async function openPage({ navigationApi = true } = {}) {
	const elements = {};
	const calls = [];
	const result = () => ({
		committed: Promise.resolve(),
		finished: Promise.reject(new Error("interrupted")),
	});
	const history = (name) => ({
		canGoBack: false,
		canGoForward: false,
		addEventListener: (_type, fn) => (history.changed = fn),
		back: () => (calls.push(name + " back"), result()),
		forward: () => (calls.push(name + " forward"), result()),
	});
	const page = { history: history("frame") };
	const window = { history: history("tab"), addEventListener() {} };
	if (navigationApi)
		Object.defineProperty(window, "navigation", {
			get() {
				return (this ?? window).history;
			},
		});
	const frameEvents = {};
	const frame = {
		addEventListener: (type, fn) => (frameEvents[type] = fn),
		back: () => calls.push("fallback back"),
		forward: () => calls.push("fallback forward"),
		reload: () => calls.push("reload"),
		go() {},
		frame: { contentWindow: page, addEventListener() {}, remove() {} },
	};
	const context = vm.createContext({
		window,
		URLSearchParams,
		initProxySettings: () => ({
			ready: Promise.resolve(),
			getState: () => ({ mode: "default", connectionState: "ready" }),
		}),
		document: {
			addEventListener() {},
			getElementById: (id) =>
				id === "sj-frame"
					? null
					: (elements[id] ||= {
							addEventListener(_type, fn) {
								this.click = fn;
							},
						}),
			body: { dataset: {}, appendChild() {} },
		},
		location: { search: "?open=chess" },
		registerSW: async () => {},
		$scramjetLoadController: () => ({
			ScramjetController: class {
				init() {}
				createFrame() {
					return frame;
				}
			},
		}),
		BareMux: { BareMuxConnection: class {} },
	});
	vm.runInContext(
		readFileSync("public/index.js", "utf8").replace(/^import.*\n/, ""),
		context
	);
	await new Promise((resolve) => setTimeout(resolve, 0));
	return {
		calls,
		frame,
		page,
		frameEvents,
		changed: () => history.changed(),
		back: elements["browser-back"],
		forward: elements["browser-forward"],
		refresh: elements["browser-refresh"],
	};
}

test("back and forward follow the open page's own history", async () => {
	const ui = await openPage();
	assert.equal(ui.back.disabled, true);
	assert.equal(ui.forward.disabled, true);
	assert.equal(ui.refresh.disabled, false);
	ui.back.click();
	assert.deepEqual(ui.calls, []);

	ui.page.history.canGoBack = true;
	ui.frameEvents.urlchange();
	assert.equal(ui.back.disabled, false);
	ui.back.click();
	ui.page.history.canGoBack = false;
	ui.page.history.canGoForward = true;
	ui.changed();
	assert.equal(ui.back.disabled, true);
	assert.equal(ui.forward.disabled, false);
	ui.forward.click();
	ui.refresh.click();
	assert.deepEqual(ui.calls, ["frame back", "frame forward", "reload"]);
});

test("page controls never move the tab once the page is closed", async () => {
	const ui = await openPage();
	ui.frame.frame.contentWindow = null;
	for (const button of [ui.back, ui.forward, ui.refresh]) button.click();
	assert.deepEqual(ui.calls, []);
});

test("browsers without the Navigation API use the frame's own controls", async () => {
	const ui = await openPage({ navigationApi: false });
	assert.equal(ui.back.disabled, false);
	ui.back.click();
	ui.forward.click();
	assert.deepEqual(ui.calls, ["fallback back", "fallback forward"]);
});
