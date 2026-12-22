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
let chessKey = "";
if (chessMode) {
	document.body.dataset.chess = "true";
	document.getElementById("browser-home").textContent = "Chess home";
}

const backButton = document.getElementById("browser-back");
const forwardButton = document.getElementById("browser-forward");
const refreshButton = document.getElementById("browser-refresh");
let activeFrame;

// Scramjet deletes `navigation` from proxied windows, so read it with this page's getter.
const readNavigation = Object.getOwnPropertyDescriptor(
	window,
	"navigation"
)?.get;
function pageHistory() {
	const page = activeFrame?.frame.contentWindow;
	// Without a window the getter would return this page's own history.
	return page && readNavigation?.call(page);
}
function updatePageControls() {
	const open = Boolean(activeFrame?.frame.contentWindow);
	const history = pageHistory();
	refreshButton.disabled = !open;
	backButton.disabled = !open || history?.canGoBack === false;
	forwardButton.disabled = !open || history?.canGoForward === false;
}
function trackPage() {
	// Each document has its own history object; adding the same listener twice is harmless.
	pageHistory()?.addEventListener("currententrychange", updatePageControls);
	updatePageControls();
}
// The frame shares history with this tab, so history.back() on its first page
// would leave Gurt's Browser. The Navigation API stays inside the frame.
function step(direction) {
	const history = pageHistory();
	if (!history) {
		if (activeFrame?.frame.contentWindow) activeFrame[direction]();
		return;
	}
	if (!(direction === "back" ? history.canGoBack : history.canGoForward))
		return;
	const { committed, finished } = history[direction]();
	// A newer click or page load can cancel this one.
	committed.catch(() => {});
	finished.catch(() => {});
}
backButton.addEventListener("click", () => step("back"));
forwardButton.addEventListener("click", () => step("forward"));
refreshButton.addEventListener("click", () => {
	if (activeFrame?.frame.contentWindow) activeFrame.reload();
});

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
	if (requireManagedChess && !(await settings.selectManagedChess(chessKey))) {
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
		activeFrame = frame;
		frame.addEventListener("urlchange", trackPage);
		frame.frame.addEventListener("load", trackPage);
		updatePageControls();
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
	if (chessMode) {
		if (chessKey) await navigate(chessUrl, true);
		return;
	}
	await navigate(search(address.value, searchEngine.value));
});

document.getElementById("browser-home").addEventListener("click", () => {
	if (chessMode) {
		if (chessKey) void navigate(chessUrl, true);
		return;
	}
	document.getElementById("sj-frame")?.remove();
	proxyPanel.open = false;
	address.focus();
});
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") proxyPanel.open = false;
});

// "Open Chess" on the main site: a fixed shortcut, so a link can't open other sites.
const launch = new URLSearchParams(location.search);
if (launch.get("open") === "chess") {
	// The server just gave this visitor a sticky proxy. A connection opened before
	// that, by another tab, doesn't have it, and a personal proxy would replace it.
	void (
		launch.has("sticky") ? settings.reconnectDefault() : Promise.resolve()
	).then(() => navigate(chessUrl));
}

// Key entry belongs to the main site; never pass access keys in URLs.
if (chessMode) {
	const parents = new Set([
		"https://gurtsgames.lovable.app",
		"https://servergurt.site",
		"https://www.servergurt.site",
	]);
	let poll;
	let generation = 0;
	window.addEventListener("message", async (event) => {
		if (
			window.parent === window ||
			event.source !== window.parent ||
			!parents.has(event.origin) ||
			event.data?.type !== "gurts-chess-key" ||
			typeof event.data.key !== "string" ||
			!/^cg_[a-f0-9]{64}$/.test(event.data.key)
		)
			return;
		const key = event.data.key;
		const current = ++generation;
		clearInterval(poll);
		chessKey = "";
		document.getElementById("sj-frame")?.remove();
		// Resolves to true (usable), false (not right now) or null (key refused).
		const status = async () => {
			try {
				const response = await fetch("/chess/status", {
					cache: "no-store",
					headers: { authorization: `Bearer ${key}` },
				});
				if (current !== generation) return false;
				if (response.status === 401) {
					chessKey = "";
					document.getElementById("sj-frame")?.remove();
					clearInterval(poll);
					error.textContent = "Chess access key is invalid or unavailable.";
					window.parent.postMessage(
						{ type: "gurts-chess-status", authorized: false },
						event.origin
					);
					return null;
				}
				if (!response.ok) throw new Error();
				const result = await response.json();
				if (current !== generation) return false;
				window.parent.postMessage(
					{
						type: "gurts-chess-status",
						authorized: true,
						available: result.available,
						remaining: result.remaining,
						limit: result.limit,
						unlimited: result.unlimited === true,
						resetAt: result.resetAt,
					},
					event.origin
				);
				if (!result.available) {
					chessKey = "";
					document.getElementById("sj-frame")?.remove();
					error.textContent =
						"Chess is unavailable or the bandwidth allowance has been reached.";
				}
				return result.available === true;
			} catch {
				// The key was not refused, so keep the page open and ask again.
				if (current === generation && !chessKey)
					error.textContent = "Could not check Chess access. Retrying…";
				return false;
			}
		};
		let opened = false;
		const check = async () => {
			const usable = await status();
			if (usable && !opened && current === generation) {
				opened = true;
				chessKey = key;
				void navigate(chessUrl, true);
			}
			return usable;
		};
		if ((await check()) !== null && current === generation)
			poll = setInterval(() => void check(), 15000);
	});
}
