import http from "node:http";
import { createHash } from "node:crypto";
import { readProxyConfig } from "./chess-gateway.js";

// wisp-js does not export its TCP socket, so load it from beside its entry point.
const { NodeTCPSocket } = await import(
	new URL(
		"../server/net.mjs",
		import.meta.resolve("@mercuryworkshop/wisp-js/server")
	)
);

const cookieName = "__Host-gurt-chess";
const keyPattern = /^cg_[a-f0-9]{64}$/;
// Cloudflare's check has to come from the same address as the page it protects.
const proxiedHost =
	/^(?:(?:[a-z0-9-]+\.)*(?:chess\.com|chesscomfiles\.com)|challenges\.cloudflare\.com)$/i;
const downtime = 5 * 60000;
const grace = 2 * 60000;

function cookieKey(header) {
	for (const part of String(header || "").split(";")) {
		const [name, value] = part.trim().split("=");
		if (name === cookieName && keyPattern.test(value)) return value;
	}
	return "";
}

function openTunnel(proxy, authority) {
	return new Promise((resolve, reject) => {
		const request = http.request({
			hostname: proxy.host,
			port: proxy.port,
			method: "CONNECT",
			path: authority,
			agent: false,
			headers: { Host: authority, "Proxy-Authorization": proxy.authorization },
		});
		const fail = (reason, proxyDown) =>
			reject(Object.assign(new Error(reason), { proxyDown }));
		request.setTimeout(10000, () => request.destroy(new Error("timeout")));
		request.once("error", () => fail("unreachable", true));
		// A proxy that answers CONNECT with an ordinary response body.
		request.once("response", (response) => {
			response.destroy();
			fail("refused", [402, 407].includes(response.statusCode));
		});
		request.once("connect", (response, socket, head) => {
			if (response.statusCode !== 200) {
				socket.destroy();
				fail("refused", [402, 407].includes(response.statusCode));
				return;
			}
			socket.setTimeout(0);
			if (head.length) socket.unshift(head);
			resolve(socket);
		});
		request.end();
	});
}

// Gives each Chess key one proxy from the list. Only the traffic above uses it;
// everything else, and everyone without a key, connects straight from this server.
export function createStickyProxies({
	access,
	list = process.env.CHESS_STICKY_PROXIES,
	log = console.info,
	now = Date.now,
} = {}) {
	const entries = String(list || "")
		.split(/[\s,]+/)
		.filter(Boolean);
	const proxies = entries
		.map((entry) => readProxyConfig(entry))
		.filter(Boolean)
		.map((proxy) => ({ ...proxy, downUntil: 0 }));
	// Counts and positions only: the entries are credentials.
	if (entries.length)
		log(`[chess-sticky] ${proxies.length} of ${entries.length} proxies usable`);

	function createSession(key) {
		const start =
			createHash("sha256").update(key).digest().readUInt32BE(0) %
			proxies.length;
		let quota = null;
		let checkedAt = 0;
		let checking;
		const check = () =>
			(checking ||= access
				.authorize(key)
				.then((value) => {
					quota = value;
					checkedAt = now();
				})
				.catch(() => {}) // Database unreachable: the grace period below applies.
				.finally(() => {
					checking = undefined;
				}));
		return {
			check,
			get usable() {
				return !!quota?.available;
			},
			charge(bytes) {
				if (!quota) return false;
				if (quota.charge(bytes)) return true;
				// Out of data, rather than due for a new check or a new hour.
				if (quota.verified) return false;
				void check();
				return now() - checkedAt < grace;
			},
			async tunnel(authority) {
				for (let i = 0; i < proxies.length; i++) {
					const index = (start + i) % proxies.length;
					const proxy = proxies[index];
					if (proxy.downUntil > now()) continue;
					try {
						return await openTunnel(proxy, authority);
					} catch (error) {
						if (!error.proxyDown) throw error;
						proxy.downUntil = now() + downtime;
						log(`[chess-sticky] proxy ${index + 1} ${error.message}`);
					}
				}
				return null;
			},
		};
	}

	function socketFor(session) {
		return class extends NodeTCPSocket {
			async connect() {
				if (this.port !== 443 || !proxiedHost.test(this.hostname))
					return super.connect();
				await session.check();
				const socket = session.usable
					? await session.tunnel(`${this.hostname}:443`)
					: null;
				if (!socket) return super.connect();
				this.socket = socket;
				this.connected = true;
				this.metered = true;
				socket.setNoDelay(true);
				socket.on("data", (data) => {
					if (session.charge(data.length)) this.data_queue.put(data);
					else socket.destroy();
				});
				socket.on("error", () => {});
				socket.on("end", () => socket.destroy());
				socket.on("close", () => {
					this.data_queue.close();
					this.socket = null;
				});
			}
			async send(data) {
				if (!this.socket) return;
				if (this.metered && !session.charge(data.length)) {
					this.socket.destroy();
					return;
				}
				await super.send(data);
			}
		};
	}

	return {
		// Options for one Wisp connection; empty when the visitor has no key.
		connection(request, socket) {
			const key = proxies.length ? cookieKey(request.headers.cookie) : "";
			if (!key) return {};
			const session = createSession(key);
			// Keeps a long game's key verified and its usage reported.
			const timer = setInterval(() => void session.check(), 15000);
			timer.unref();
			socket.once("close", () => {
				clearInterval(timer);
				void session.check();
			});
			return { TCPSocket: socketFor(session) };
		},
		// The main site posts the key here, so it never appears in an address.
		register(fastify) {
			fastify.register(async (scope) => {
				scope.addContentTypeParser(
					"application/x-www-form-urlencoded",
					{ parseAs: "string", bodyLimit: 1024 },
					(_request, body, done) => done(null, new URLSearchParams(body))
				);
				scope.post("/chess/open", async (request, reply) => {
					const key = request.body?.get?.("key") || "";
					let allowed = false;
					try {
						allowed =
							proxies.length > 0 &&
							keyPattern.test(key) &&
							!!(await access.authorize(key));
					} catch {
						/* Could not check the key: open Chess without a proxy. */
					}
					reply.header("Cache-Control", "no-store");
					if (allowed)
						reply.header(
							"Set-Cookie",
							`${cookieName}=${key}; Path=/; Secure; HttpOnly; SameSite=Strict`
						);
					return reply.redirect(
						allowed ? "/?open=chess&sticky=1" : "/?open=chess",
						303
					);
				});
			});
		},
	};
}
