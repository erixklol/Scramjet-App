import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { WebSocket, WebSocketServer } from "ws";
import {
	bearerKey,
	createChessAccess,
	CHESS_HOURLY_BYTES,
} from "./chess-access.js";

export const CHESS_HOME = "https://www.chess.com/";
const maxBody = 8 * 1024 * 1024;
const maxUpload = 1024 * 1024;
const domains = ["chess.com", "chesscomfiles.com"];
const isChessSiteHost = (host) =>
	host === "chess.com" || host.endsWith(".chess.com");
const verificationHost = "challenges.cloudflare.com";
// Cloudflare redirects api.js to a versioned copy, e.g. /turnstile/v0/g/<hash>/api.js.
const verificationScript = /^\/turnstile\/v0\/(?:[a-z]\/[0-9a-f]+\/)?api\.js$/;
const isChessHost = (host) =>
	domains.some((domain) => host === domain || host.endsWith("." + domain));
const isVerificationResource = (url) =>
	url.hostname === verificationHost &&
	(verificationScript.test(url.pathname) ||
		(url.pathname.startsWith("/cdn-cgi/challenge-platform/") &&
			!/%(?:2f|5c|2e)/i.test(url.pathname)));
const forbiddenHeaders =
	/^(host|connection|content-length|transfer-encoding|upgrade|keep-alive|te|trailer|expect|accept-encoding|proxy-.*|sec-websocket-.*)$/i;

export function chessTarget(value, websocket = false) {
	try {
		const url = new URL(value);
		if (
			url.protocol !== (websocket ? "wss:" : "https:") ||
			url.username ||
			url.password ||
			url.port ||
			url.hash
		)
			return null;
		if (
			!isChessHost(url.hostname) &&
			(websocket || !isVerificationResource(url))
		)
			return null;
		return url;
	} catch {
		return null;
	}
}

export function safeHeaders(input) {
	const headers = Object.create(null);
	for (const [name, value] of Object.entries(input || {})) {
		if (
			forbiddenHeaders.test(name) ||
			!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)
		)
			continue;
		const values = Array.isArray(value) ? value : [value];
		if (
			values.length > 30 ||
			values.some(
				(v) => typeof v !== "string" || /[\r\n\0]/.test(v) || v.length > 32768
			)
		)
			continue;
		headers[name.toLowerCase()] = values.join(", ");
	}
	return headers;
}

export function readProxyConfig(raw) {
	if (!raw) return null;
	try {
		const url = new URL(raw.includes("://") ? raw : "http://" + raw);
		if (
			url.protocol !== "http:" ||
			!url.hostname ||
			!url.username ||
			!url.password ||
			url.pathname !== "/" ||
			url.search ||
			url.hash
		)
			return null;
		return {
			host: url.hostname,
			port: Number(url.port || 80),
			authorization:
				"Basic " +
				Buffer.from(
					decodeURIComponent(url.username) +
						":" +
						decodeURIComponent(url.password)
				).toString("base64"),
		};
	} catch {
		return null;
	}
}

export class ChessProxyAgent extends https.Agent {
	constructor(proxy) {
		super({
			keepAlive: true,
			maxSockets: 12,
			maxTotalSockets: 16,
			timeout: 30000,
		});
		this.proxy = proxy;
	}
	createConnection(options, callback) {
		// HTTP request targets are validated separately before the agent is used.
		// Only the exact verification host may be added to the TLS tunnel list.
		const host = options.host;
		if (
			typeof host !== "string" ||
			(chessTarget("https://" + host + "/")?.hostname !== host &&
				host !== verificationHost) ||
			Number(options.port || 443) !== 443
		)
			return callback(new Error("Destination blocked."));
		const authority = host + ":443";
		let completed = false;
		const finish = (error, socket) => {
			if (completed) {
				socket?.destroy();
				return;
			}
			completed = true;
			callback(error, socket);
		};
		const secure = (connection) => {
			const secured = tls.connect({
				...connection,
				servername: host,
				rejectUnauthorized: true,
			});
			secured.setTimeout(10000, () =>
				secured.destroy(new Error("TLS timed out."))
			);
			secured.once("error", (error) =>
				finish(
					new Error(
						error.message === "TLS timed out."
							? "TLS timed out."
							: "Destination TLS failed."
					)
				)
			);
			secured.once("secureConnect", () => {
				secured.setTimeout(0);
				finish(null, secured);
			});
		};
		// No proxy: connect straight from this server, under the same host check.
		if (!this.proxy) {
			secure({ host, port: 443 });
			return undefined;
		}
		const tunnel = http.request({
			hostname: this.proxy.host,
			port: this.proxy.port,
			method: "CONNECT",
			path: authority,
			agent: false,
			headers: {
				Host: authority,
				"Proxy-Authorization": this.proxy.authorization,
			},
		});
		tunnel.setTimeout(10000, () =>
			tunnel.destroy(new Error("Proxy timed out."))
		);
		tunnel.once("error", (error) =>
			finish(
				new Error(
					error.message === "Proxy timed out."
						? "Proxy timed out."
						: "Proxy connection failed."
				)
			)
		);
		tunnel.once("connect", (response, socket, head) => {
			if (response.statusCode !== 200) {
				socket.destroy();
				finish(
					new Error(
						response.statusCode === 407
							? "Proxy authentication rejected."
							: "Proxy rejected the connection."
					)
				);
				return;
			}
			if (head.length) socket.unshift(head);
			secure({ socket });
		});
		tunnel.end();
		return undefined;
	}
}

export function createBudget(limit) {
	let used = 0;
	return {
		get available() {
			return used < limit;
		},
		get used() {
			return used;
		},
		charge(bytes) {
			if (!Number.isSafeInteger(bytes) || bytes < 0 || used + bytes > limit) {
				used = limit;
				return false;
			}
			used += bytes;
			return true;
		},
	};
}

function navigation(headers) {
	return (
		headers["sec-fetch-mode"] === "navigate" ||
		["document", "iframe"].includes(headers["sec-fetch-dest"])
	);
}
function allowedRequest(url, method, headers) {
	if (!url) return false;
	if (url.hostname === verificationHost) {
		// Let the genuine challenge script/embedded frame run; do not permit
		// arbitrary methods or verification APIs. Scramjet can label the embedded
		// frame "document", so its destination cannot tell it from a page load.
		return (
			isVerificationResource(url) &&
			["GET", "HEAD", "POST", "OPTIONS"].includes(method) &&
			(!verificationScript.test(url.pathname) ||
				(!navigation(headers) && ["GET", "HEAD"].includes(method)))
		);
	}
	return !navigation(headers) || isChessSiteHost(url.hostname);
}
// Site name and a fixed reason only: never the path, query, headers or body.
function describeRejection(value, headers) {
	try {
		const { protocol, hostname } = new URL(value);
		const reason = !chessTarget(value)
			? "address"
			: navigation(headers)
				? "navigation"
				: "method";
		return `${hostname || protocol} (${reason})`;
	} catch {
		return "invalid address";
	}
}
function responseEnvelope(
	status,
	headers = {},
	body = Buffer.alloc(0),
	statusText = ""
) {
	return { status, statusText, headers, body: body.toString("base64") };
}
const redirectHome = () => responseEnvelope(302, { location: [CHESS_HOME] });
const denied = () =>
	responseEnvelope(
		403,
		{ "content-type": ["text/plain"] },
		Buffer.from("Chess-only mode: destination blocked.")
	);
const unavailable = (status, message) =>
	responseEnvelope(
		status,
		{ "content-type": ["text/plain; charset=utf-8"] },
		Buffer.from(message)
	);

// Never expose raw upstream errors: they may contain URLs, cookies or secrets.
function chessFailureReason(error) {
	const reasons = new Map([
		["Destination blocked.", "destination denied"],
		["Proxy timed out.", "proxy tunnel timed out"],
		["Proxy connection failed.", "proxy gateway connection failed"],
		["Proxy authentication rejected.", "proxy authentication rejected"],
		["Proxy rejected the connection.", "proxy tunnel rejected"],
		["TLS timed out.", "destination TLS timed out"],
		["Destination TLS failed.", "destination TLS validation failed"],
		["Chess request timed out.", "upstream request timed out"],
		["Chess bandwidth limit.", "response size limit reached"],
		["Unsupported encoding.", "unsupported upstream response encoding"],
		["Chess response failed.", "upstream response processing failed"],
	]);
	return reasons.get(error?.message) || "upstream request failed";
}

function upstreamFetch(agent, url, method, headers, body, budget) {
	return new Promise((resolve, reject) => {
		const request = https.request(
			url,
			{
				method,
				agent,
				headers: {
					...headers,
					"accept-encoding": "identity",
					...(body.length ? { "content-length": body.length } : {}),
				},
			},
			(response) => {
				const parts = [];
				let length = 0;
				response.on("data", (chunk) => {
					if (
						!budget.charge(chunk.length) ||
						(length += chunk.length) > maxBody
					) {
						response.destroy(new Error("Chess bandwidth limit."));
						return;
					}
					parts.push(chunk);
				});
				response.once("error", reject);
				response.once("end", () => {
					try {
						let data = Buffer.concat(parts);
						const raw = Object.create(null);
						for (let i = 0; i < response.rawHeaders.length; i += 2) {
							const name = response.rawHeaders[i].toLowerCase();
							if (!forbiddenHeaders.test(name) && name !== "content-encoding")
								(raw[name] ||= []).push(response.rawHeaders[i + 1]);
						}
						const encoding = response.headers["content-encoding"];
						const options = { maxOutputLength: maxBody };
						if (data.length && encoding === "gzip")
							data = gunzipSync(data, options);
						else if (data.length && encoding === "deflate")
							data = inflateSync(data, options);
						else if (data.length && encoding === "br")
							data = brotliDecompressSync(data, options);
						else if (data.length && encoding && encoding !== "identity")
							throw new Error("Unsupported encoding.");
						if (
							response.statusCode >= 300 &&
							response.statusCode < 400 &&
							raw.location
						) {
							const destination = new URL(raw.location[0], url);
							destination.hash = "";
							if (
								!allowedRequest(chessTarget(destination.href), method, headers)
							) {
								resolve(navigation(headers) ? redirectHome() : denied());
								return;
							}
						}
						resolve(
							responseEnvelope(
								response.statusCode,
								raw,
								data,
								response.statusMessage
							)
						);
					} catch (error) {
						reject(
							new Error(
								error.message === "Unsupported encoding."
									? "Unsupported encoding."
									: "Chess response failed."
							)
						);
					}
				});
			}
		);
		request.setTimeout(20000, () =>
			request.destroy(new Error("Chess request timed out."))
		);
		request.once("error", reject);
		request.end(body);
	});
}

function sameOrigin(request) {
	if (!request.headers.origin) return false;
	try {
		const origin = new URL(request.headers.origin);
		return (
			origin.host === request.headers.host &&
			["https:", "http:"].includes(origin.protocol)
		);
	} catch {
		return false;
	}
}

export function createChessGateway({
	proxyUrl = process.env.CHESS_PROXY_URL,
	enabled = process.env.CHESS_PROXY_ENABLED === "true",
	direct = process.env.CHESS_DIRECT !== "false",
	limit = Number(process.env.CHESS_PROXY_MAX_BYTES || 20000000),
	fetchUpstream = upstreamFetch,
	agentFactory = (proxy) => new ChessProxyAgent(proxy),
	diagnosticLog = console.info,
	access = createChessAccess(),
} = {}) {
	const proxy = enabled && !direct ? readProxyConfig(proxyUrl) : null;
	const budget = createBudget(
		Number.isSafeInteger(limit) && limit > 0
			? Math.min(limit, 80000000)
			: 20000000
	);
	const agent = enabled && (direct || proxy) ? agentFactory(proxy) : null;
	const sockets = new WebSocketServer({
		noServer: true,
		maxPayload: maxUpload,
	});
	let active = 0,
		activeSockets = 0;
	const uncapped = { available: true, charge: () => true };
	// Administrators' keys do not use or hit the shared process limit.
	const sharedBudget = (quota) => (quota?.unlimited ? uncapped : budget);
	const available = (quota) => !!agent && sharedBudget(quota).available;
	const lastLog = new Map();
	// Log fixed categories and blocked site names; never paths, headers, bodies or credentials.
	function note(category) {
		const now = Date.now();
		for (const [name, at] of lastLog)
			if (now - at >= 60000) lastLog.delete(name);
		if (lastLog.has(category) || lastLog.size >= 50) return;
		lastLog.set(category, now);
		diagnosticLog(`[chess-gateway] ${category}`);
	}
	function combined(quota) {
		if (!quota) return budget; // internal test fixture calls only
		const shared = sharedBudget(quota);
		let refused = false;
		return {
			get available() {
				return !refused && quota.available && shared.available;
			},
			get quotaExceeded() {
				return refused || !quota.available;
			},
			charge(bytes) {
				if (!shared.available || !quota.charge(bytes)) {
					refused = true;
					return false;
				}
				return shared.charge(bytes);
			},
		};
	}
	const quotaLimit = () => {
		note("hourly key allowance reached");
		return unavailable(
			429,
			"Hourly Chess access allowance reached or expired."
		);
	};
	async function relay(payload, quota) {
		const requestBudget = combined(quota);
		const shared = sharedBudget(quota);
		const headers = safeHeaders(payload?.headers);
		const url = chessTarget(payload?.url);
		const method = String(payload?.method || "GET").toUpperCase();
		if (!allowedRequest(url, method, headers)) {
			note(
				`request rejected by destination policy: ${describeRejection(payload?.url, headers)}`
			);
			return navigation(headers) ? redirectHome() : denied();
		}
		if (!available(quota)) {
			note("connection disabled or bandwidth cap reached");
			return unavailable(
				503,
				"Shared Chess proxy is disabled or its test bandwidth limit was reached."
			);
		}
		if (requestBudget.quotaExceeded) return quotaLimit();
		if (
			!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(
				method
			)
		)
			return denied();
		if (active >= 12) {
			note("HTTP concurrency limit reached");
			return unavailable(429, "Chess connection busy. Try again shortly.");
		}
		if (
			typeof payload?.body !== "string" ||
			payload.body.length > Math.ceil((maxUpload * 4) / 3) + 4 ||
			!/^[A-Za-z0-9+/]*={0,2}$/.test(payload.body)
		)
			return responseEnvelope(413);
		const body = Buffer.from(payload.body, "base64");
		if (
			body.length > maxUpload ||
			(["GET", "HEAD"].includes(method) && body.length)
		)
			return responseEnvelope(413);
		if (!requestBudget.charge(body.length + 2048)) {
			if (requestBudget.quotaExceeded && shared.available) return quotaLimit();
			note("connection disabled or bandwidth cap reached");
			return unavailable(503, "Shared Chess proxy bandwidth limit reached.");
		}
		active++;
		try {
			const response = await fetchUpstream(
				agent,
				url,
				method,
				headers,
				body,
				requestBudget
			);
			if (response.status >= 500) note("relay server-error response");
			else if (response.status >= 400) note("relay client-error response");
			return response;
		} catch (error) {
			if (requestBudget.quotaExceeded && shared.available) return quotaLimit();
			if (!shared.available) {
				note("connection disabled or bandwidth cap reached");
				return unavailable(503, "Shared Chess proxy bandwidth limit reached.");
			}
			note("upstream transport failure");
			return unavailable(
				502,
				`The Chess connection failed (${chessFailureReason(error)}). Contact the site owner.`
			);
		} finally {
			active--;
		}
	}
	function register(fastify) {
		fastify.get("/chess/status", async (request, reply) => {
			reply.header("Cache-Control", "no-store");
			const quota = await access.authorize(
				bearerKey(request.headers.authorization)
			);
			if (!quota)
				return reply
					.code(401)
					.send({ error: "Chess access key invalid or unavailable." });
			return reply.send({
				enabled: !!agent,
				available: available(quota) && quota.available,
				unlimited: quota.unlimited,
				remaining: quota.remaining,
				limit: CHESS_HOURLY_BYTES,
				resetAt: new Date(quota.resetAt).toISOString(),
			});
		});
		fastify.post(
			"/chess/relay",
			{ bodyLimit: 2 * 1024 * 1024 },
			async (request, reply) => {
				if (!sameOrigin(request.raw))
					return reply.code(403).send({ error: "Forbidden" });
				const quota = await access.authorize(
					bearerKey(request.headers.authorization)
				);
				if (!quota)
					return reply
						.code(401)
						.send({ error: "Chess access key invalid or unavailable." });
				return reply
					.header("Cache-Control", "no-store")
					.send(await relay(request.body, quota));
			}
		);
	}
	function upgrade(request, socket, head) {
		if (!sameOrigin(request) || !agent || activeSockets >= 6) {
			socket.destroy();
			return;
		}
		sockets.handleUpgrade(request, socket, head, (client) => {
			activeSockets++;
			let upstream;
			let requestBudget;
			let started = false;
			const timer = setTimeout(
				() => client.close(1008, "Connection request timed out"),
				5000
			);
			const close = () => {
				clearTimeout(timer);
				upstream?.terminate();
			};
			client.once("close", () => {
				activeSockets--;
				close();
			});
			client.on("error", close);
			client.on("message", async (data, binary) => {
				if (!started) {
					started = true;
					try {
						if (binary || data.length > 65536) throw new Error();
						const {
							url: target,
							protocols,
							headers,
							key,
						} = JSON.parse(data.toString());
						const quota = await access.authorize(key);
						if (!quota || client.readyState !== WebSocket.OPEN)
							throw new Error();
						clearTimeout(timer);
						requestBudget = combined(quota);
						const url = chessTarget(target, true);
						if (
							!url ||
							!Array.isArray(protocols) ||
							protocols.length > 8 ||
							!protocols.every(
								(p) => typeof p === "string" && p.length < 128
							) ||
							!requestBudget.charge(4096)
						)
							throw new Error();
						upstream = new WebSocket(url, protocols, {
							agent,
							headers: safeHeaders(headers),
							followRedirects: false,
							handshakeTimeout: 15000,
							maxPayload: maxUpload,
							perMessageDeflate: false,
						});
						upstream.once("open", () => {
							if (client.readyState === WebSocket.OPEN)
								client.send(
									JSON.stringify({ type: "open", protocol: upstream.protocol })
								);
						});
						upstream.on("message", (message, isBinary) => {
							if (
								!requestBudget.charge(message.length + 64) ||
								client.bufferedAmount > maxBody
							) {
								client.close(1008, "Chess bandwidth limit");
								close();
								return;
							}
							if (client.readyState === WebSocket.OPEN)
								client.send(
									isBinary
										? message
										: JSON.stringify({
												type: "message",
												text: message.toString(),
											}),
									{ binary: isBinary }
								);
						});
						upstream.once("error", () => {
							note("upstream WebSocket failure");
							client.close(1011, "Chess connection failed");
						});
						upstream.once("close", () => client.close(1000));
					} catch {
						note("WebSocket request rejected");
						client.close(1008, "Chess destination blocked");
					}
					return;
				}
				if (
					!upstream ||
					upstream.readyState !== WebSocket.OPEN ||
					upstream.bufferedAmount > maxBody ||
					!requestBudget?.charge(data.length + 64)
				) {
					client.close(1008, "Chess connection unavailable");
					close();
					return;
				}
				upstream.send(data, { binary });
			});
		});
	}
	return { register, upgrade, relay, budget, available };
}
