import { initProxySettings } from "./proxy-settings.js";
/**
 * @type {HTMLFormElement}
 */
const form = document.getElementById("sj-form");
/**
 * @type {HTMLInputElement}
 */
const address = document.getElementById("sj-address");
/**
 * @type {HTMLInputElement}
 */
const searchEngine = document.getElementById("sj-search-engine");
/**
 * @type {HTMLParagraphElement}
 */
const error = document.getElementById("sj-error");
/**
 * @type {HTMLPreElement}
 */
const errorCode = document.getElementById("sj-error-code");

const { ScramjetController } = $scramjetLoadController();

const scramjet = new ScramjetController({
	files: {
		wasm: "/scram/scramjet.wasm.wasm",
		all: "/scram/scramjet.all.js",
		sync: "/scram/scramjet.sync.js",
	},
});

scramjet.init();

const connection = new BareMux.BareMuxConnection("/proxy-worker.js?v=2");

const settings = initProxySettings(connection);

const proxyPanel = document.getElementById("proxy-settings");
const chessUrl = "https://www.chess.com/";

async function navigate(url, requireCustom = false) {
	error.textContent = "";
	errorCode.textContent = "";
	try {
		await registerSW();
	} catch (err) {
		error.textContent = "Failed to register service worker.";
		errorCode.textContent = "Check browser support and reload.";
		return;
	}

	await settings.ready;
	const state = settings.getState();
	if (
		requireCustom &&
		(state.mode !== "custom" || state.connectionState !== "ready")
	) {
		error.textContent =
			"Connect your personal proxy first, then open Chess.com.";
		proxyPanel.open = true;
		return;
	}
	if (state.connectionState === "failed") {
		error.textContent =
			"The selected proxy connection failed. Check Proxy Settings and retry.";
		proxyPanel.open = true;
		return;
	}
	proxyPanel.open = false;
	document.getElementById("sj-frame")?.remove();
	const frame = scramjet.createFrame();
	frame.frame.id = "sj-frame";
	frame.frame.title = "Browser content";
	document.body.appendChild(frame.frame);
	frame.go(url);
}

form.addEventListener("submit", async (event) => {
	event.preventDefault();
	await navigate(search(address.value, searchEngine.value));
});

document
	.getElementById("open-chess")
	.addEventListener("click", () => navigate(chessUrl, true));
document.getElementById("browser-home").addEventListener("click", () => {
	document.getElementById("sj-frame")?.remove();
	proxyPanel.open = false;
	address.focus();
});
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") proxyPanel.open = false;
});

// Only a fixed, allowlisted shortcut may arrive from the main Gurt's Games site.
if (new URLSearchParams(location.search).get("app") === "chess") {
	void navigate(chessUrl, true);
}
