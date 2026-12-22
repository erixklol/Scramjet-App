import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createChessAccess, CHESS_HOURLY_BYTES } from "../src/chess-access.js";

const digest = (key) => createHash("sha256").update(key).digest("hex");
const keys = ["cg_" + "a".repeat(64), "cg_" + "b".repeat(64)];

function database() {
	const db = {
		clock: Date.parse("2026-12-20T12:00:00Z"),
		down: false,
		rows: new Map(keys.map((key) => [digest(key), { used: 0 }])),
	};
	db.options = {
		dbUrl: "https://db.test",
		dbKey: "fixture",
		now: () => db.clock,
		fetchImpl: async (url, request) => {
			if (db.down) throw new Error("private detail");
			assert.equal(url.pathname, "/rest/v1/rpc/chess_access_use");
			assert.ok(!keys.some((key) => request.body.includes(key)));
			const { p_digest, p_bytes } = JSON.parse(request.body);
			const row = db.rows.get(p_digest);
			if (!row || row.revoked) return Response.json({ allowed: false });
			if (!row.end || row.end <= db.clock) {
				row.end = db.clock + 3600000;
				row.used = 0;
			}
			row.used += p_bytes;
			return Response.json({
				allowed: true,
				used: row.used,
				unlimited: row.unlimited,
				reset_at: new Date(row.end).toISOString(),
			});
		},
	};
	return db;
}

test("per-key hourly allowance survives a restart, is shared between gateways and cannot be exceeded", async () => {
	const db = database();
	const access = createChessAccess(db.options);
	assert.equal(await access.authorize("invalid"), null);
	assert.equal(await access.authorize("cg_" + "c".repeat(64)), null);
	const a = await access.authorize(keys[0]);
	const b = await access.authorize(keys[1]);
	assert.equal(a.remaining, CHESS_HOURLY_BYTES);
	assert.equal(a.charge(2_000_000), true);
	assert.equal(a.remaining, 13_000_000);
	assert.equal(await access.authorize(keys[0]), a);
	assert.equal(a.remaining, 13_000_000);
	assert.equal(b.remaining, CHESS_HOURLY_BYTES);

	const restarted = createChessAccess(db.options);
	const c = await restarted.authorize(keys[0]);
	assert.equal(c.remaining, 13_000_000);
	assert.equal(c.charge(3_000_000), true);
	await restarted.authorize(keys[0]);
	await access.authorize(keys[0]);
	assert.equal(a.remaining, 10_000_000);

	assert.equal(a.charge(10_000_001), false);
	assert.equal(a.remaining, 0);
	assert.equal(a.charge(1), false);
	await access.authorize(keys[0]);
	assert.equal((await restarted.authorize(keys[0])).available, false);

	db.rows.get(digest(keys[1])).revoked = true;
	assert.equal(await access.authorize(keys[1]), null);
	assert.equal(b.charge(1), false);
	db.clock += 3600000;
	assert.equal((await access.authorize(keys[0])).remaining, CHESS_HOURLY_BYTES);
});

test("overlapping checks never lose usage", async () => {
	const db = database();
	const access = createChessAccess(db.options);
	const quota = await access.authorize(keys[0]);
	quota.charge(1_000_000);
	const first = access.authorize(keys[0]);
	quota.charge(2_000_000);
	const second = access.authorize(keys[0]);
	assert.equal(quota.remaining, 12_000_000);
	await Promise.all([first, second]);
	assert.equal(quota.remaining, 12_000_000);
	assert.equal(db.rows.get(digest(keys[0])).used, 3_000_000);
});

test("a brief outage keeps a verified key for up to a minute, then fails closed", async () => {
	const db = database();
	const access = createChessAccess(db.options);
	const quota = await access.authorize(keys[0]);
	quota.charge(1_000_000);
	db.down = true;
	assert.equal(await access.authorize(keys[0]), quota);
	assert.equal(quota.remaining, 14_000_000);
	const refused = {
		statusCode: 503,
		message: "Chess access check unavailable.",
	};
	await assert.rejects(access.authorize(keys[1]), refused);
	db.clock += 60001;
	await assert.rejects(access.authorize(keys[0]), refused);
	assert.equal(quota.charge(1), false);
	db.down = false;
	assert.equal(await access.authorize(keys[0]), quota);
	assert.equal(quota.remaining, 14_000_000);
});

test("an unconfigured database fails closed", async () => {
	assert.equal(
		await createChessAccess({ dbUrl: "", dbKey: "" }).authorize(keys[0]),
		null
	);
});

test("administrators have no hourly limit, usage is still recorded, and losing the role restores it", async () => {
	const db = database();
	const access = createChessAccess(db.options);
	const row = db.rows.get(digest(keys[0]));
	row.unlimited = true;
	const quota = await access.authorize(keys[0]);
	assert.equal(quota.charge(CHESS_HOURLY_BYTES * 3), true);
	assert.equal(quota.available, true);
	assert.equal(quota.remaining, CHESS_HOURLY_BYTES);
	await access.authorize(keys[0]);
	assert.equal(row.used, CHESS_HOURLY_BYTES * 3);
	row.unlimited = false;
	await access.authorize(keys[0]);
	assert.equal(quota.available, false);
	assert.equal(quota.charge(1), false);
});
