import CurlTransport from "/personal-curl/index.mjs";
import ChessTransport from "/chess-transport.js";
/* BareMux wire-compatible transport host. No dynamic function evaluation or transport logging. */
let client;
let initialization;
let verified = false;
const quiet = () => {};
for (const key of ["log", "info", "debug", "warn", "error"])
	console[key] = quiet;
function diagnostic(error, phase) {
	if (
		phase === "initialize" &&
		error?.message === "libcurl runtime initialization failed."
	)
		return "Browser network runtime failed to initialize. Reload Gurt's Browser.";
	const code = /(?:error code|Transport code) (\d{1,3})\b/i.exec(
		String(error?.message || "")
	)?.[1];
	const messages = {
		5: "Proxy hostname could not be resolved.",
		6: "Destination hostname could not be resolved.",
		7: "Proxy or destination is unreachable.",
		28: "Connection timed out.",
		35: "TLS connection failed.",
		60: "TLS certificate validation failed.",
		67: "Proxy authentication failed.",
		97: "SOCKS negotiation failed. Check credentials and provider access rules.",
	};
	return (
		(code && messages[code]) ||
		(phase === "initialize"
			? "Transport initialization failed."
			: "Proxy verification request failed.")
	);
}
async function initialize(options, owner) {
	let phase = "initialize";
	try {
		if (options.managedChess) {
			client = new ChessTransport(options.chessKey);
			await client.init();
			verified = true;
			owner.postMessage({ state: "ready", ip: "" });
			return;
		}
		client = new CurlTransport(options);
		await client.init();
		// The normal default route should not depend on a third-party IP-check service.
		// A custom route and explicit connection tests require successful verification.
		if (!options.proxy && !options.verify) {
			verified = true;
			owner.postMessage({ state: "ready", ip: "" });
			return;
		}
		phase = "verify";
		const response = await client.request(
			new URL("https://api.ipify.org?format=json"),
			"GET",
			undefined,
			{},
			null
		);
		if (response.status !== 200) throw new Error();
		const body = await new Response(response.body).json();
		if (typeof body.ip !== "string" || !/^[0-9a-fA-F:.]+$/.test(body.ip))
			throw new Error();
		verified = true;
		owner.postMessage({ state: "ready", ip: body.ip });
	} catch (error) {
		const message = options.managedChess
			? "Shared Chess proxy is unavailable. Contact the site owner."
			: diagnostic(error, phase);
		owner.postMessage({ state: "failed", message });
		throw new Error(message);
	}
}
self.onconnect = ({ ports: [port] }) => {
	port.onmessage = async ({ data }) => {
		if (data.shutdown) {
			self.close();
			return;
		}
		if (data.configure) {
			if (initialization) return;
			initialization = initialize(data.configure, port);
			initialization.catch(quiet);
			return;
		}
		const { message, port: reply } = data;
		if (!message || !reply) return;
		if (message.type === "ping") {
			reply.postMessage({ type: "pong" });
			return;
		}
		try {
			if (!initialization) throw new Error("Transport initialization failed.");
			await initialization;
			if (!verified) throw new Error("Transport initialization failed.");
			if (message.type === "fetch") {
				const f = message.fetch;
				const response = await client.request(
					new URL(f.remote),
					f.method,
					f.body,
					f.headers,
					null
				);
				const transfers =
					response.body instanceof ReadableStream ||
					response.body instanceof ArrayBuffer
						? [response.body]
						: [];
				reply.postMessage({ type: "fetch", fetch: response }, transfers);
			} else if (message.type === "websocket") {
				const w = message.websocket;
				const [send, close] = client.connect(
					new URL(w.url),
					w.protocols,
					w.requestHeaders,
					(protocol) =>
						w.channel.postMessage({ type: "open", args: [protocol] }),
					(body) =>
						w.channel.postMessage(
							{ type: "message", args: [body] },
							body instanceof ArrayBuffer ? [body] : []
						),
					(code, reason) =>
						w.channel.postMessage({ type: "close", args: [code, reason] }),
					() =>
						w.channel.postMessage({
							type: "error",
							args: ["Connection failed."],
						})
				);
				w.channel.onmessage = ({ data: m }) => {
					if (m.type === "data") send(m.data);
					else if (m.type === "close") close(m.closeCode, m.closeReason);
				};
				reply.postMessage({ type: "websocket" });
			} else if (message.type === "get")
				reply.postMessage({ type: "get", name: "/libcurl/index.mjs" });
		} catch (error) {
			reply.postMessage({
				type: "error",
				error: new Error(
					verified
						? diagnostic(error, "request")
						: "Transport initialization or proxy verification failed."
				),
			});
		}
	};
	port.start();
};
