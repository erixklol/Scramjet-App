import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "url";
import { hostname } from "node:os";
import { server as wisp, logging } from "@mercuryworkshop/wisp-js/server";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { createChessAccess } from "./chess-access.js";
import { createChessGateway } from "./chess-gateway.js";
import { createStickyProxies } from "./chess-sticky.js";
import { adaptCurlTransport } from "./libcurl-adapter.js";
import { adaptScramjet } from "./scramjet-adapter.js";

import { scramjetPath } from "@mercuryworkshop/scramjet/path";
import { libcurlPath } from "@mercuryworkshop/libcurl-transport";
import { baremuxPath } from "@mercuryworkshop/bare-mux/node";

const publicPath = fileURLToPath(new URL("../public/", import.meta.url));
const chessAccess = createChessAccess();
const chessGateway = createChessGateway({ access: chessAccess });
const stickyProxies = createStickyProxies({ access: chessAccess });
// Apply the narrowly scoped compatibility patch to the pinned upstream bundle.
const curlSource = readFileSync(libcurlPath + "/index.mjs", "utf8");
const personalCurlSource = adaptCurlTransport(curlSource);
const scramjetSource = adaptScramjet(
	readFileSync(scramjetPath + "/scramjet.all.js", "utf8")
);
const scramjetTag = `"${createHash("sha256").update(scramjetSource).digest("hex")}"`;

// Wisp Configuration: Refer to the documentation at https://www.npmjs.com/package/@mercuryworkshop/wisp-js

logging.set_level(logging.NONE);
Object.assign(wisp.options, {
	allow_udp_streams: false,
	hostname_blacklist: [/example\.com/],
	dns_servers: ["1.1.1.3", "1.0.0.3"],
});

const fastify = Fastify({
	serverFactory: (handler) => {
		return createServer()
			.on("request", (req, res) => {
				res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
				res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
				handler(req, res);
			})
			.on("upgrade", (req, socket, head) => {
				if (req.url === "/chess/socket")
					chessGateway.upgrade(req, socket, head);
				else if (req.url === "/wisp/")
					wisp.routeRequest(
						req,
						socket,
						head,
						stickyProxies.connection(req, socket)
					);
				else socket.end();
			});
	},
});

// Worker/module upgrades must not reuse stale HTTP-cache responses.
fastify.addHook("onSend", async (request, reply, payload) => {
	const path = request.url.split("?")[0];
	if (
		path === "/" ||
		/^\/(index\.(html|js|css)|proxy-[^/]+\.js|chess-transport\.js|sw\.js|register-sw\.js|personal-curl\/index\.mjs)$/.test(
			path
		)
	) {
		reply.header("Cache-Control", "no-store");
	}
	return payload;
});

chessGateway.register(fastify);
stickyProxies.register(fastify);

fastify.register(fastifyStatic, {
	root: publicPath,
	decorateReply: true,
});
fastify.get("/personal-curl/index.mjs", (_request, reply) =>
	reply.type("application/javascript").send(personalCurlSource)
);

// Every proxied page loads this, so let browsers keep it until it changes.
fastify.get("/scram/scramjet.all.js", (request, reply) => {
	reply.header("Cache-Control", "no-cache").header("ETag", scramjetTag);
	if (request.headers["if-none-match"] === scramjetTag)
		return reply.code(304).send();
	return reply.type("application/javascript").send(scramjetSource);
});

fastify.register(fastifyStatic, {
	root: scramjetPath,
	prefix: "/scram/",
	decorateReply: false,
});

fastify.register(fastifyStatic, {
	root: libcurlPath,
	prefix: "/libcurl/",
	decorateReply: false,
});

fastify.register(fastifyStatic, {
	root: baremuxPath,
	prefix: "/baremux/",
	decorateReply: false,
});

fastify.setNotFoundHandler((res, reply) => {
	return reply.code(404).type("text/html").sendFile("404.html");
});

fastify.server.on("listening", () => {
	const address = fastify.server.address();

	// by default we are listening on 0.0.0.0 (every interface)
	// we just need to list a few
	console.log("Listening on:");
	console.log(`\thttp://localhost:${address.port}`);
	console.log(`\thttp://${hostname()}:${address.port}`);
	console.log(
		`\thttp://${
			address.family === "IPv6" ? `[${address.address}]` : address.address
		}:${address.port}`
	);
});

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function shutdown() {
	console.log("SIGTERM signal received: closing HTTP server");
	fastify.close();
	process.exit(0);
}

let port = parseInt(process.env.PORT || "");

if (isNaN(port)) port = 8080;

fastify.listen({
	port: port,
	host: process.env.HOST || "0.0.0.0",
});
