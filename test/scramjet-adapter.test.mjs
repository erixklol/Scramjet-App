import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { adaptScramjet } from "../src/scramjet-adapter.js";

const source = readFileSync(
	"node_modules/@mercuryworkshop/scramjet/dist/scramjet.all.js",
	"utf8"
);

function socketHeaders(cookies, url) {
	const adapted = adaptScramjet(source);
	const start = adapted.indexOf("let a=e.bare.createWebSocket(") + 6;
	const call = adapted.slice(start, adapted.indexOf(",s={", start));
	const asked = [];
	const headers = new Function("e", "n", "t", `return ${call}`)(
		{
			url: new URL("https://www.chess.com/play"),
			bare: { createWebSocket: (_url, _protocols, _null, sent) => sent },
			cookieStore: {
				getCookies(target, fromScript) {
					asked.push([target.href, fromScript]);
					return cookies;
				},
			},
		},
		{ args: [url] },
		{ navigator: { userAgent: "test" } }
	);
	return { headers, asked };
}

test("a WebSocket carries the site's cookies, including secure ones", () => {
	const { headers, asked } = socketHeaders(
		"session=mock",
		"wss://live.chess.com/socket"
	);
	assert.deepEqual(headers, {
		"User-Agent": "test",
		Origin: "https://www.chess.com",
		Cookie: "session=mock",
	});
	// Scramjet only gives out secure cookies for an https: address.
	assert.deepEqual(asked, [["https://live.chess.com/socket", false]]);
});

test("a WebSocket to a site without cookies has no Cookie header", () => {
	const { headers } = socketHeaders("", "wss://live.chess.com/socket");
	assert.equal("Cookie" in headers, false);
});

test("adapter rejects an unexpected upstream bundle", () => {
	assert.throws(() => adaptScramjet("other"), /compatibility changed/);
});
