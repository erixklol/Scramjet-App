importScripts("/scram/scramjet.all.js");

const { ScramjetServiceWorker } = $scramjetLoadWorker();
const scramjet = new ScramjetServiceWorker();

// Replace older workers without waiting for every tab to close.
self.addEventListener("install", () => self.skipWaiting());

// Browsers stop an idle worker after about 30 seconds. Scramjet keeps cookies in
// memory and can't read back the ones it saves, so that logged people out.
let savedCookies = "{}";
function cookieRecord(mode, run) {
	return new Promise((resolve, reject) => {
		const open = indexedDB.open("$scramjet", 1);
		open.onerror = () => reject(open.error);
		open.onsuccess = () => {
			const db = open.result;
			try {
				const change = db.transaction("cookies", mode);
				const request = run(change.objectStore("cookies"));
				change.oncomplete = () => resolve(request.result);
				change.onabort = () => reject(change.error);
			} catch (error) {
				reject(error);
			} finally {
				db.close(); // Takes effect once the transaction is done.
			}
		};
	});
}
const cookiesRestored = cookieRecord("readonly", (store) =>
	store.get("cookies")
).then(
	(saved) => {
		if (!saved) return;
		savedCookies = JSON.stringify(saved);
		scramjet.cookieStore.cookies = {
			...saved,
			...scramjet.cookieStore.cookies,
		};
	},
	() => {} // Nothing saved yet.
);
async function saveCookies() {
	const cookies = scramjet.cookieStore.dump();
	if (cookies === savedCookies) return;
	savedCookies = cookies;
	await cookieRecord("readwrite", (store) =>
		store.put(JSON.parse(cookies), "cookies")
	).catch(() => (savedCookies = ""));
}

async function handleRequest(event) {
	await scramjet.loadConfig();
	if (scramjet.route(event)) {
		// A page load that wakes this worker leaves BareMux with a permanently
		// rejected port, because no window exists yet. Look again now that one does.
		try {
			await scramjet.client.worker.port;
		} catch {
			scramjet.client.worker.createChannel();
		}
		await cookiesRestored;
		const response = await scramjet.fetch(event);
		event.waitUntil(saveCookies());
		return response;
	}
	return fetch(event.request);
}

self.addEventListener("fetch", (event) => {
	event.respondWith(handleRequest(event));
});
