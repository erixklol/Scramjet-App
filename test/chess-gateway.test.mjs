import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { PassThrough } from "node:stream";
import Fastify from "fastify";
import { WebSocket } from "ws";
import {
	ChessProxyAgent,
	chessTarget,
	createChessGateway,
	readProxyConfig,
	safeHeaders,
	CHESS_HOME,
} from "../src/chess-gateway.js";

test("strict destination validation handles host lookalikes, ports and protocols", () => {
	for (const url of [
		"https://chess.com/",
		"https://www.chess.com/play",
		"https://images.chesscomfiles.com/a",
		"https://challenges.cloudflare.com/turnstile/v0/api.js",
		"https://challenges.cloudflare.com/turnstile/v0/g/17ee31ac63b7/api.js?onload=x&render=explicit",
		"https://challenges.cloudflare.com/cdn-cgi/challenge-platform/fixture",
	])
		assert.ok(chessTarget(url));
	for (const url of [
		"http://chess.com",
		"https://chess.com.evil.test/",
		"https://notchess.com",
		"https://chess.com@evil.test",
		"https://x:y@chess.com",
		"https://chess.com:444",
		"https://127.0.0.1/",
		"file:///etc/passwd",
		"https://chess.com./",
		"https://evil.test/#chess.com",
		"https://challenges.cloudflare.com/",
		"https://challenges.cloudflare.com/turnstile/v0/siteverify",
		"https://challenges.cloudflare.com/turnstile/v0/g/17ee31ac63b7/siteverify",
		"https://challenges.cloudflare.com/turnstile/v0/g/a/b/api.js",
		"https://challenges.cloudflare.com.evil.test/turnstile/v0/api.js",
		"https://challenges.cloudflare.com/cdn-cgi/challenge-platform/%2f..%2fother",
		"https://other.cloudflare.com/turnstile/v0/api.js",
	])
		assert.equal(chessTarget(url), null, url);
	assert.ok(chessTarget("wss://www.chess.com/socket", true));
	assert.equal(chessTarget("wss://evil.test/chess.com", true), null);
	assert.equal(
		chessTarget(
			"wss://challenges.cloudflare.com/cdn-cgi/challenge-platform/fixture",
			true
		),
		null
	);
});

test("only genuine HTTPS challenge resources are permitted, not other navigation or verification API calls", async () => {
	const calls = [];
	const gateway = createChessGateway({
		enabled: true,
		proxyUrl: "test:test@proxy.test:8080",
		agentFactory: () => ({}),
		fetchUpstream: async (_agent, url, method) => {
			calls.push([url.pathname, method]);
			return { status: 200 };
		},
	});
	const script = "https://challenges.cloudflare.com/turnstile/v0/api.js";
	const frame =
		"https://challenges.cloudflare.com/cdn-cgi/challenge-platform/fixture";
	const request = (url, method = "GET", headers = {}) =>
		gateway.relay({ url, method, headers, body: "" });
	assert.equal(
		(await request(script, "GET", { "Sec-Fetch-Dest": "script" })).status,
		200
	);
	assert.equal(
		(
			await request(frame, "GET", {
				"Sec-Fetch-Mode": "navigate",
				"Sec-Fetch-Dest": "iframe",
			})
		).status,
		200
	);
	assert.equal((await request(frame, "POST")).status, 200);
	assert.equal(
		(
			await request(frame, "GET", {
				"Sec-Fetch-Mode": "navigate",
				"Sec-Fetch-Dest": "document",
			})
		).status,
		200
	);
	for (const url of [script, "https://challenges.cloudflare.com/other"])
		assert.equal(
			(
				await request(url, "GET", {
					"Sec-Fetch-Mode": "navigate",
					"Sec-Fetch-Dest": "document",
				})
			).headers.location[0],
			CHESS_HOME
		);
	assert.equal((await request(script, "POST")).status, 403);
	assert.equal(
		(
			await request(
				"https://challenges.cloudflare.com/turnstile/v0/g/17ee31ac63b7/api.js",
				"POST"
			)
		).status,
		403
	);
	assert.equal((await request(frame, "DELETE")).status, 403);
	assert.equal(
		(
			await request(
				"https://challenges.cloudflare.com/turnstile/v0/siteverify",
				"POST"
			)
		).status,
		403
	);
	assert.equal(
		(await request("https://example.org/cdn-cgi/challenge-platform/fixture"))
			.status,
		403
	);
	assert.equal(calls.length, 4);
});

test("credentials are server configuration and spoofed hop headers are dropped", () => {
	const proxy = readProxyConfig("test-user:test-pass@proxy.test:8080");
	assert.equal(proxy.host, "proxy.test");
	assert.equal(
		proxy.authorization,
		"Basic " + Buffer.from("test-user:test-pass").toString("base64")
	);
	assert.equal(readProxyConfig("https://proxy.test/"), null);
	assert.deepEqual(
		{
			...safeHeaders({
				Host: "evil.test",
				"Proxy-Authorization": "wrong",
				"Content-Length": "999",
				Upgrade: "websocket",
				Cookie: "session=mock",
				Origin: CHESS_HOME,
				"x-inject": "invalid\r\nvalue",
			}),
		},
		{ cookie: "session=mock", origin: CHESS_HOME }
	);
});

test("managed route is disabled by default and never forwards non-Chess requests", async () => {
	let calls = 0;
	const gateway = createChessGateway({
		enabled: false,
		proxyUrl: "test:test@proxy.test:8080",
		fetchUpstream: () => {
			calls++;
		},
	});
	assert.equal(
		(await gateway.relay({ url: CHESS_HOME, body: "" })).status,
		503
	);
	assert.equal(calls, 0);
});

test("blocked navigation redirects; blocked subresources do not touch proxy; usage cap stops more requests", async () => {
	let calls = 0;
	const gateway = createChessGateway({
		enabled: true,
		proxyUrl: "test:test@proxy.test:8080",
		limit: 4096,
		agentFactory: () => ({}),
		fetchUpstream: async (_agent, url, _method, headers) => {
			calls++;
			assert.equal(url.hostname, "www.chess.com");
			assert.equal(headers.host, undefined);
			return { status: 200 };
		},
	});
	assert.equal(
		(
			await gateway.relay({
				url: "https://example.org/",
				headers: { "Sec-Fetch-Mode": "navigate" },
				body: "",
			})
		).headers.location[0],
		CHESS_HOME
	);
	assert.equal(
		(await gateway.relay({ url: "https://example.org/image.png", body: "" }))
			.status,
		403
	);
	assert.equal(
		(
			await gateway.relay({
				url: "https://images.chesscomfiles.com/",
				headers: { "Sec-Fetch-Dest": "document" },
				body: "",
			})
		).status,
		302
	);
	assert.equal(calls, 0);
	assert.equal(
		(
			await gateway.relay({
				url: CHESS_HOME,
				headers: { Host: "evil.test" },
				body: "",
			})
		).status,
		200
	);
	assert.equal(
		(await gateway.relay({ url: CHESS_HOME, body: "" })).status,
		200
	);
	assert.equal(
		(await gateway.relay({ url: CHESS_HOME, body: "" })).status,
		503
	);
	assert.equal(calls, 2);
});

test("cross-origin callers blocked, status contains no credentials", async () => {
	const key = "cg_" + "a".repeat(64);
	let remaining = 4096;
	let calls = 0;
	const quota = {
		resetAt: Date.now() + 3600000,
		get remaining() {
			return remaining;
		},
		get available() {
			return remaining > 0;
		},
		charge(bytes) {
			if (bytes > remaining) {
				remaining = 0;
				return false;
			}
			remaining -= bytes;
			return true;
		},
	};
	const gateway = createChessGateway({
		enabled: true,
		proxyUrl: "test:test@proxy.test:8080",
		agentFactory: () => ({}),
		access: { authorize: async (value) => (value === key ? quota : null) },
		fetchUpstream: async () => {
			calls++;
			return { status: 200 };
		},
	});
	const app = Fastify();
	gateway.register(app);
	const status = await app.inject("/chess/status");
	assert.equal(status.statusCode, 401);
	const auth = {
		authorization: `Bearer ${key}`,
		host: "browser.test",
		origin: "https://browser.test",
	};
	const authorizedStatus = await app.inject({
		url: "/chess/status",
		headers: auth,
	});
	assert.equal(authorizedStatus.json().remaining, 4096);
	assert.ok(!authorizedStatus.body.includes(key));
	const relay = (headers, url = CHESS_HOME) =>
		app.inject({
			method: "POST",
			url: "/chess/relay",
			headers,
			payload: { url, body: "" },
		});
	assert.equal(
		(await relay({ host: "browser.test", origin: "https://browser.test" }))
			.statusCode,
		401
	);
	assert.equal((await relay(auth, "https://evil.test/")).json().status, 403);
	assert.equal(calls, 0);
	assert.equal((await relay(auth)).json().status, 200);
	assert.equal((await relay(auth)).json().status, 200);
	assert.equal((await relay(auth)).json().status, 429);
	assert.equal(calls, 2);
	const forbidden = await app.inject({
		method: "POST",
		url: "/chess/relay",
		headers: { host: "browser.test", origin: "https://evil.test" },
		payload: { url: CHESS_HOME, body: "" },
	});
	assert.equal(forbidden.statusCode, 403);
	await app.close();
});

test("actual CONNECT agent sends only the chosen approved hostname and authenticated proxy header", async () => {
	let captured;
	const server = http.createServer();
	server.on("connect", (req, socket) => {
		captured = { url: req.url, auth: req.headers["proxy-authorization"] };
		socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const agent = new ChessProxyAgent({
		host: "127.0.0.1",
		port: server.address().port,
		authorization: "Basic fixture",
	});
	try {
		await assert.rejects(
			new Promise((resolve, reject) =>
				https.get(CHESS_HOME, { agent }, resolve).on("error", reject)
			),
			/Proxy authentication rejected/
		);
		assert.deepEqual(captured, {
			url: "www.chess.com:443",
			auth: "Basic fixture",
		});
		captured = undefined;
		await assert.rejects(
			new Promise((resolve, reject) =>
				https.get("https://evil.test", { agent }, resolve).on("error", reject)
			),
			/blocked/
		);
		assert.equal(captured, undefined);
	} finally {
		agent.destroy();
		await new Promise((resolve) => server.close(resolve));
	}
});

test("relay reports a safe failure category without exposing upstream error details", async () => {
	for (const [error, message] of [
		["Proxy authentication rejected.", "proxy authentication rejected"],
		["Destination TLS failed.", "destination TLS validation failed"],
		["Unsupported encoding.", "unsupported upstream response encoding"],
		["failure containing a private credential", "upstream request failed"],
	]) {
		const gateway = createChessGateway({
			enabled: true,
			proxyUrl: "test:test@proxy.test:8080",
			agentFactory: () => ({}),
			fetchUpstream: async () => {
				throw new Error(error);
			},
		});
		const response = await gateway.relay({ url: CHESS_HOME, body: "" });
		assert.equal(response.status, 502);
		const body = Buffer.from(response.body, "base64").toString("utf8");
		assert.ok(body.includes(message));
		assert.ok(!body.includes("private credential"));
		assert.ok(!body.includes("proxy.test"));
	}
});

test("gateway diagnostics are bounded and do not log request data", async () => {
	const logs = [];
	let attempts = 0;
	const gateway = createChessGateway({
		enabled: true,
		proxyUrl: "test:secret@proxy.test:8080",
		agentFactory: () => ({}),
		diagnosticLog: (message) => logs.push(message),
		fetchUpstream: async () => {
			if (++attempts === 1) return { status: 403 };
			throw new Error("secret URL or credentials");
		},
	});
	const relay = (url) =>
		gateway.relay({ url, headers: { Cookie: "secret" }, body: "" });
	await relay("https://example.test/secret");
	await relay("https://example.test/secret");
	await relay("https://user:secret@example.test:444/secret?secret#secret");
	await relay("https://challenges.cloudflare.com/secret");
	await relay("blob:secret");
	await relay("secret");
	await relay("https://www.chess.com/?secret=1");
	await relay("https://www.chess.com/?secret=2");
	await relay("https://www.chess.com/?secret=3");
	assert.deepEqual(logs, [
		"[chess-gateway] request rejected by destination policy: example.test (address)",
		"[chess-gateway] request rejected by destination policy: challenges.cloudflare.com (address)",
		"[chess-gateway] request rejected by destination policy: blob: (address)",
		"[chess-gateway] request rejected by destination policy: invalid address",
		"[chess-gateway] relay client-error response",
		"[chess-gateway] upstream transport failure",
	]);
	for (let i = 0; i < 100; i++) await relay(`https://site${i}.test/`);
	assert.equal(logs.length, 50);
});

test("WebSocket gateway rejects an offsite target before dialing the proxy", async () => {
	const gateway = createChessGateway({
		enabled: true,
		proxyUrl: "test:test@proxy.test:8080",
		agentFactory: () => ({}),
	});
	const server = http.createServer();
	server.on("upgrade", (req, socket, head) =>
		gateway.upgrade(req, socket, head)
	);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const host = "127.0.0.1:" + server.address().port;
	try {
		const socket = new WebSocket("ws://" + host + "/chess/socket", {
			origin: "http://" + host,
		});
		const code = await new Promise((resolve, reject) => {
			socket.on("open", () =>
				socket.send(
					JSON.stringify({
						url: "wss://evil.test/socket",
						protocols: [],
						headers: {},
					})
				)
			);
			socket.on("close", resolve);
			socket.on("error", reject);
		});
		assert.equal(code, 1008);
		assert.equal(gateway.budget.used, 0);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

test("direct mode skips the proxy but keeps the host check, TLS validation and off switch", async (t) => {
	const chosen = (options) => {
		let proxy = "none";
		const gateway = createChessGateway({
			enabled: true,
			proxyUrl: "test:test@proxy.test:8080",
			agentFactory: (value) => ((proxy = value), {}),
			...options,
		});
		return [proxy, gateway.available()];
	};
	assert.deepEqual(chosen({ direct: true }), [null, true]);
	assert.equal(chosen({ direct: false })[0].host, "proxy.test");
	assert.deepEqual(chosen({ direct: false, proxyUrl: "" }), ["none", false]);
	assert.deepEqual(chosen({ direct: true, enabled: false }), ["none", false]);

	const connect = t.mock.method(tls, "connect", () => {
		const socket = new PassThrough();
		socket.setTimeout = () => {};
		process.nextTick(() => socket.emit("error", new Error("fixture")));
		return socket;
	});
	const agent = new ChessProxyAgent(null);
	const get = (url) =>
		new Promise((resolve, reject) =>
			https.get(url, { agent }, resolve).on("error", reject)
		);
	await assert.rejects(get("https://evil.test"), /blocked/);
	assert.equal(connect.mock.callCount(), 0);
	await assert.rejects(get(CHESS_HOME), /Destination TLS failed/);
	assert.deepEqual(connect.mock.calls[0].arguments[0], {
		host: "www.chess.com",
		port: 443,
		servername: "www.chess.com",
		rejectUnauthorized: true,
	});
	agent.destroy();
});

test("an unlimited key works past the process limit, which still stops other keys", async () => {
	const gateway = createChessGateway({
		enabled: true,
		direct: true,
		limit: 4096,
		agentFactory: () => ({}),
		diagnosticLog: () => {},
		fetchUpstream: async (_agent, _url, _method, _headers, _body, budget) => ({
			status: budget.charge(1_000_000) ? 200 : 500,
		}),
	});
	const key = (unlimited) => ({
		unlimited,
		available: true,
		charge: () => true,
	});
	const load = async (quota, url = CHESS_HOME) =>
		(await gateway.relay({ url, body: "" }, quota)).status;
	assert.equal(await load(key(true)), 200);
	assert.equal(gateway.budget.used, 0);
	assert.equal(await load(key(false)), 500);
	assert.equal(await load(key(false)), 503);
	assert.equal(await load(key(true)), 200);
	assert.equal(await load(key(true), "https://example.org/"), 403);
});
