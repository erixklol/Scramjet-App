importScripts("/scram/scramjet.all.js");

const { ScramjetServiceWorker } = $scramjetLoadWorker();
const scramjet = new ScramjetServiceWorker();

// Replace older workers without waiting for every tab to close.
self.addEventListener("install", () => self.skipWaiting());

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
		return scramjet.fetch(event);
	}
	return fetch(event.request);
}

self.addEventListener("fetch", (event) => {
	event.respondWith(handleRequest(event));
});
