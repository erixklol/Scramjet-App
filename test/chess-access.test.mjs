import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createChessAccess, CHESS_HOURLY_BYTES } from "../src/chess-access.js";

test("per-key hourly allowance is shared, fails closed and cannot reset on a second process", async () => {
	let clock = Date.parse("2026-12-20T12:00:00Z");
	const keys = ["cg_" + "a".repeat(64), "cg_" + "b".repeat(64)];
	const rows = new Map(
		keys.map((key, id) => [
			createHash("sha256").update(key).digest("hex"),
			{ id: String(id) },
		])
	);
	const fetchImpl = async (_url, request) => {
		assert.ok(!keys.some((key) => request.body.includes(key)));
		const { p_digest, p_instance } = JSON.parse(request.body);
		const row = rows.get(p_digest);
		if (!row || row.revoked) return Response.json({ allowed: false });
		if (!row.end || row.end <= clock) {
			row.end = clock + 3600000;
			row.lease = p_instance;
		}
		return Response.json({
			id: row.id,
			allowed: row.lease === p_instance,
			reset_at: new Date(row.end).toISOString(),
		});
	};
	const options = {
		dbUrl: "https://db.test",
		dbKey: "fixture",
		fetchImpl,
		now: () => clock,
	};
	const access = createChessAccess(options);
	assert.equal(await access.authorize("invalid"), null);
	assert.equal(await access.authorize("cg_" + "c".repeat(64)), null);
	const a = await access.authorize(keys[0]);
	const b = await access.authorize(keys[1]);
	assert.equal(a.remaining, CHESS_HOURLY_BYTES);
	assert.equal(a.charge(2_000_000), true);
	assert.equal(await access.authorize(keys[0]), a);
	assert.equal(a.remaining, 13_000_000);
	assert.equal(b.remaining, CHESS_HOURLY_BYTES);
	assert.equal(await createChessAccess(options).authorize(keys[0]), null);
	assert.equal(a.charge(13_000_001), false);
	assert.equal(a.remaining, 0);
	assert.equal(a.charge(1), false);
	rows.get(createHash("sha256").update(keys[1]).digest("hex")).revoked = true;
	assert.equal(await access.authorize(keys[1]), null);
	clock += 60001;
	assert.equal(b.charge(1), false);
	clock += 3600000;
	assert.equal(
		(await createChessAccess(options).authorize(keys[0])).remaining,
		CHESS_HOURLY_BYTES
	);
});

test("unconfigured and unreachable databases fail closed", async () => {
	const key = "cg_" + "a".repeat(64);
	assert.equal(
		await createChessAccess({ dbUrl: "", dbKey: "" }).authorize(key),
		null
	);
	assert.equal(
		await createChessAccess({
			dbUrl: "https://db.test",
			dbKey: "fixture",
			fetchImpl: async () => {
				throw new Error();
			},
		}).authorize(key),
		null
	);
});
