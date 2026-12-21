// Browser-side transport. The owner proxy URL and credentials never leave the server.
function encodeBody(bytes) {
	let value = "";
	for (let start = 0; start < bytes.length; start += 16384)
		value += String.fromCharCode(...bytes.subarray(start, start + 16384));
	return btoa(value);
}

export default class ChessTransport {
	constructor(key) {
		this.key = key;
	}
	async init() {
		const response = await fetch("/chess/status", {
			cache: "no-store",
			headers: { authorization: `Bearer ${this.key}` },
		});
		const status = await response.json();
		if (!response.ok || !status.enabled || !status.available)
			throw new Error("Shared Chess proxy unavailable.");
	}
	async request(url, method, body, headers) {
		const bytes = body
			? new Uint8Array(await new Response(body).arrayBuffer())
			: new Uint8Array();
		if (bytes.length > 1024 * 1024) throw new Error("Upload too large.");
		const response = await fetch("/chess/relay", {
			method: "POST",
			credentials: "omit",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${this.key}`,
			},
			body: JSON.stringify({
				url: url.href,
				method,
				headers,
				body: encodeBody(bytes),
			}),
		});
		if (!response.ok) throw new Error("Shared Chess connection failed.");
		const result = await response.json();
		return {
			status: result.status,
			statusText: result.statusText,
			headers: result.headers,
			body:
				method === "HEAD" || [204, 205, 304].includes(result.status)
					? undefined
					: Uint8Array.from(atob(result.body), (char) => char.charCodeAt(0))
							.buffer,
		};
	}
	connect(url, protocols, headers, onopen, onmessage, onclose, onerror) {
		const socket = new WebSocket(
			(location.protocol === "https:" ? "wss:" : "ws:") +
				"//" +
				location.host +
				"/chess/socket"
		);
		socket.binaryType = "arraybuffer";
		let opened = false;
		socket.onopen = () =>
			socket.send(
				JSON.stringify({ url: url.href, protocols, headers, key: this.key })
			);
		socket.onmessage = (event) => {
			if (typeof event.data !== "string") {
				if (opened) onmessage(event.data);
				return;
			}
			try {
				const message = JSON.parse(event.data);
				if (message.type === "open" && !opened) {
					opened = true;
					onopen(message.protocol);
				} else if (message.type === "message" && opened)
					onmessage(message.text);
			} catch {
				onerror("Invalid Chess socket response.");
			}
		};
		socket.onerror = () => onerror("Shared Chess socket failed.");
		socket.onclose = (event) => onclose(event.code, event.reason);
		return [
			(data) => {
				if (opened && socket.readyState === WebSocket.OPEN) socket.send(data);
			},
			(code, reason) => socket.close(code, reason),
		];
	}
}
