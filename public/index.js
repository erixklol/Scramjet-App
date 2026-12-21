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

const connection = new BareMux.BareMuxConnection("/proxy-worker.js?v=4");

const settings = initProxySettings(connection);

const proxyPanel = document.getElementById("proxy-settings");
const chessUrl = "https://www.chess.com/";
const chessMode = new URLSearchParams(location.search).get("app") === "chess";
if (chessMode) {
	document.body.dataset.chess = "true";
	document.getElementById("browser-home").textContent = "Chess home";
}

async function navigate(url, requireManagedChess = false) {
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
	if (requireManagedChess && !(await settings.selectManagedChess())) {
		error.textContent =
			"The shared Chess connection is unavailable. Try again later or contact the site owner.";
		return;
	}
	const state = settings.getState();
	if (
		requireManagedChess &&
		(state.mode !== "chess" || state.connectionState !== "ready")
	)
		return;
	if (!requireManagedChess && state.mode === "chess") {
		error.textContent =
			"Chess-only mode is active in this browser profile. Select Default or your personal proxy in Proxy Settings to browse other sites.";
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
	let frame;
	try {
		frame = scramjet.createFrame();
		frame.frame.id = "sj-frame";
		frame.frame.title = "Browser content";
		document.body.appendChild(frame.frame);
		await frame.go(url);
	} catch {
		frame?.frame.remove();
		error.textContent = requireManagedChess
			? "The embedded Chess page could not open. Retry or open Chess.com directly."
			: "The page could not open. Please retry.";
	}
}

form.addEventListener("submit", async (event) => {
	event.preventDefault();
	if (chessMode) return navigate(chessUrl, true);
	await navigate(search(address.value, searchEngine.value));
});

document.getElementById("open-chess").addEventListener("click", () => {
	if (chessMode) void navigate(chessUrl, true);
	else location.assign("/?app=chess");
});
document.getElementById("browser-home").addEventListener("click", () => {
	if (chessMode) {
		void navigate(chessUrl, true);
		return;
	}
	document.getElementById("sj-frame")?.remove();
	proxyPanel.open = false;
	address.focus();
});
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") proxyPanel.open = false;
});

// Only a fixed, allowlisted shortcut may arrive from the main Gurt's Games site.
if (chessMode) {
	void navigate(chessUrl, true);
}
