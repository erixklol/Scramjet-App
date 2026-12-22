import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import Fastify from "fastify";
import { server as wisp, logging } from "@mercuryworkshop/wisp-js/server";
import { client as wispClient } from "@mercuryworkshop/wisp-js/client";
import { createStickyProxies } from "../src/chess-sticky.js";

logging.set_level(logging.NONE);
const friend = "cg_" + "a".repeat(64);
const other = "cg_" + "b".repeat(64);

function fakeAccess(limit = Infinity) {
	const quotas = new Map();
	return {
		quotas,
		authorize: async (key) => {
			if (key !== friend && key !== other) return null;
			if (!quotas.has(key))
				quotas.set(key, {
					used: 0,
					verified: true,
					get available() {
						return this.verified && this.used < limit;
					},
					charge(bytes) {
						if (!this.available) return false;
						this.used += bytes;
						return this.used <= limit;
					},
				});
			return quotas.get(key);
		},
	};
}

// A CONNECT proxy that answers every tunnel with its own login, then echoes.
async function proxyServer(t) {
	const seen = [];
	const refused = new Set();
	const server = http.createServer();
	server.on("connect", (request, socket) => {
		const login = Buffer.from(
			request.headers["proxy-authorization"].slice(6),
			"base64"
		).toString();
		seen.push([login, request.url]);
		socket.on("error", () => {});
		if (refused.has(login)) {
			socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
			return;
		}
		socket.write("HTTP/1.1 200 OK\r\n\r\n" + login);
		socket.pipe(socket);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const list = [1, 2, 3, 4]
		.map((n) => `user${n}:secret@127.0.0.1:${server.address().port}`)
		.join("\n");
	return { seen, refused, list };
}

async function wispServer(t, sticky) {
	const server = http.createServer();
	// The Node client cannot send cookies, so tests put the key in the path.
	server.on("upgrade", (request, socket, head) => {
		request.headers.cookie = `x=1; __Host-gurt-chess=${request.url.slice(1, -1)}`;
		wisp.routeRequest(
			request,
			socket,
			head,
			sticky.connection(request, socket)
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	return server.address().port;
}

// Opens one stream the way the browser does and resolves with its first data.
async function open(t, port, key, host, targetPort = 443) {
	const client = new wispClient.ClientConnection(
		`ws://127.0.0.1:${port}/${key}/`
	);
	await new Promise((resolve, reject) => {
		client.onopen = resolve;
		client.onerror = client.onclose = reject;
	});
	t.after(() => client.close());
	const stream = client.create_stream(host, targetPort);
	const next = () =>
		new Promise((resolve) => {
			stream.onmessage = (data) => resolve(Buffer.from(data).toString());
			stream.onclose = () => resolve("closed");
		});
	return { stream, next, first: await next() };
}

test("a key keeps the same proxy across connections, and only for Chess traffic", async (t) => {
	const proxy = await proxyServer(t);
	const logs = [];
	const access = fakeAccess();
	const sticky = createStickyProxies({
		access,
		list: proxy.list + "\nnot-a-proxy",
		log: (line) => logs.push(line),
	});
	const port = await wispServer(t, sticky);
	const a = await open(t, port, friend, "www.chess.com");
	const b = await open(t, port, friend, "images.chesscomfiles.com");
	const c = await open(t, port, friend, "challenges.cloudflare.com");
	assert.match(a.first, /^user\d:secret$/);
	assert.equal(b.first, a.first);
	assert.equal(c.first, a.first);
	const echoed = a.next();
	a.stream.send(new TextEncoder().encode("move"));
	assert.equal(await echoed, "move");
	assert.equal(access.quotas.get(friend).used, 3 * a.first.length + 8);
	assert.deepEqual(
		proxy.seen.map(([, target]) => target),
		[
			"www.chess.com:443",
			"images.chesscomfiles.com:443",
			"challenges.cloudflare.com:443",
		]
	);
	assert.deepEqual(logs, ["[chess-sticky] 4 of 5 proxies usable"]);

	// These take the ordinary route, which refuses this made-up name.
	const before = proxy.seen.length;
	for (const [key, host, targetPort] of [
		[friend, "chess.com.invalid", 443],
		[friend, "www.chess.com.invalid", 443],
		[friend, "notchess.invalid", 443],
	])
		assert.equal((await open(t, port, key, host, targetPort)).first, "closed");
	assert.equal(proxy.seen.length, before);
	for (const key of ["", "cg_short", other + "0"])
		assert.deepEqual(
			sticky.connection(
				{ headers: { cookie: `__Host-gurt-chess=${key}` } },
				{ once() {} }
			),
			{}
		);
});

test("a refused proxy is skipped without logging its login", async (t) => {
	const proxy = await proxyServer(t);
	const logs = [];
	const sticky = createStickyProxies({
		access: fakeAccess(),
		list: proxy.list,
		log: (line) => logs.push(line),
	});
	const port = await wispServer(t, sticky);
	const { first } = await open(t, port, friend, "www.chess.com");
	proxy.refused.add(first);
	const moved = (await open(t, port, friend, "www.chess.com")).first;
	assert.match(moved, /^user\d:secret$/);
	assert.notEqual(moved, first);
	assert.equal((await open(t, port, friend, "www.chess.com")).first, moved);
	assert.match(logs[1], /^\[chess-sticky\] proxy \d refused$/);
	assert.ok(!logs.join().includes("secret"));
});

test("a used-up key closes its Chess connection and stops using the proxy", async (t) => {
	const proxy = await proxyServer(t);
	const sticky = createStickyProxies({
		access: fakeAccess(20),
		list: proxy.list,
		log() {},
	});
	const port = await wispServer(t, sticky);
	const { stream, next } = await open(t, port, friend, "www.chess.com");
	const closed = next();
	stream.send(new TextEncoder().encode("x".repeat(50)));
	assert.equal(await closed, "closed");
	const used = proxy.seen.length;
	const session = new (sticky.connection(
		{ headers: { cookie: `__Host-gurt-chess=${friend}` } },
		{ once() {} }
	).TCPSocket)("www.chess.com", 443);
	const direct = t.mock.method(
		Object.getPrototypeOf(Object.getPrototypeOf(session)),
		"connect",
		async () => {}
	);
	await session.connect();
	assert.equal(direct.mock.callCount(), 1);
	assert.equal(proxy.seen.length, used);
});

test("Open Chess sets a private cookie only for an accepted key", async () => {
	const post = async (options, body) => {
		const app = Fastify();
		createStickyProxies({
			access: fakeAccess(),
			list: "u:p@proxy.test:1",
			log() {},
			...options,
		}).register(app);
		const reply = await app.inject({
			method: "POST",
			url: "/chess/open",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body,
		});
		await app.close();
		return [
			reply.statusCode,
			reply.headers.location,
			reply.headers["set-cookie"],
		];
	};
	assert.deepEqual(await post({}, `key=${friend}`), [
		303,
		"/?open=chess&sticky=1",
		`__Host-gurt-chess=${friend}; Path=/; Secure; HttpOnly; SameSite=Strict`,
	]);
	const plain = [303, "/?open=chess", undefined];
	assert.deepEqual(await post({}, `key=cg_${"c".repeat(64)}`), plain);
	assert.deepEqual(await post({}, "key=%0d%0aSet-Cookie"), plain);
	assert.deepEqual(await post({ list: "" }, `key=${friend}`), plain);
	const down = { authorize: async () => Promise.reject(new Error("down")) };
	assert.deepEqual(await post({ access: down }, `key=${friend}`), plain);
});

test("an hourly rollover keeps a running game open, but a revoked key does not", async (t) => {
	const proxy = await proxyServer(t);
	const access = fakeAccess();
	const sticky = createStickyProxies({ access, list: proxy.list, log() {} });
	const port = await wispServer(t, sticky);
	const { stream, next } = await open(t, port, friend, "www.chess.com");
	const say = (text) => {
		const reply = next();
		stream.send(new TextEncoder().encode(text));
		return reply;
	};
	access.quotas.get(friend).verified = false;
	access.quotas.delete(friend);
	assert.equal(await say("hour over"), "hour over");
	assert.equal(access.quotas.has(friend), true);
	access.quotas.get(friend).verified = false;
	access.authorize = async () => null;
	assert.equal(await say("revoked"), "closed");
});
