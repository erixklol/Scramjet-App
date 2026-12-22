import { createHash } from "node:crypto";

export const CHESS_HOURLY_BYTES = 15_000_000;
const keyPattern = /^cg_[a-f0-9]{64}$/;
export const bearerKey = (header) =>
	typeof header === "string" && header.startsWith("Bearer ")
		? header.slice(7)
		: "";

export function createChessAccess({
	dbUrl = process.env.CHESS_ACCESS_DB_URL,
	dbKey = process.env.CHESS_ACCESS_DB_KEY,
	fetchImpl = fetch,
	now = Date.now,
	limit = CHESS_HOURLY_BYTES,
} = {}) {
	const quotas = new Map();
	let endpoint;
	try {
		const url = new URL(dbUrl);
		if (url.protocol === "https:" && !url.username && !url.password && dbKey)
			endpoint = new URL("/rest/v1/rpc/chess_access_use", url);
	} catch {
		/* fail closed until configured */
	}
	function createQuota(resetAt) {
		return {
			resetAt,
			verifiedUntil: 0,
			unlimited: false, // Set by the database for administrators' own keys.
			recorded: 0, // Total the database has confirmed, from every gateway.
			reporting: 0, // Sent to the database, not confirmed yet.
			pending: 0, // Counted here, not sent yet.
			get remaining() {
				if (this.unlimited) return limit;
				return Math.max(
					0,
					limit - this.recorded - this.reporting - this.pending
				);
			},
			get verified() {
				return now() < this.resetAt && now() < this.verifiedUntil;
			},
			get available() {
				return this.verified && this.remaining > 0;
			},
			charge(bytes) {
				if (!this.available || !Number.isSafeInteger(bytes) || bytes < 0)
					return false;
				const allowed = this.unlimited || bytes <= this.remaining;
				this.pending += allowed ? bytes : this.remaining;
				return allowed;
			},
		};
	}
	// Returns null for a refused key. Throws when the key could not be checked.
	async function authorize(key) {
		if (!endpoint || typeof key !== "string" || !keyPattern.test(key))
			return null;
		const digest = createHash("sha256").update(key).digest("hex");
		const known = quotas.get(digest);
		const bytes = known?.pending ?? 0;
		if (known) {
			known.pending = 0;
			known.reporting += bytes;
		}
		let claim;
		try {
			const response = await fetchImpl(endpoint, {
				method: "POST",
				headers: {
					apikey: dbKey,
					"content-type": "application/json",
					...(dbKey.startsWith("eyJ")
						? { authorization: `Bearer ${dbKey}` }
						: {}),
				},
				body: JSON.stringify({ p_digest: digest, p_bytes: bytes }),
				signal: AbortSignal.timeout(5000),
			});
			if (!response.ok) throw new Error();
			claim = await response.json();
			if (typeof claim?.allowed !== "boolean") throw new Error();
		} catch {
			// The report may have landed; counting it twice is the safe direction.
			if (known) known.pending += bytes;
			// A brief outage keeps a key that passed within the last minute.
			if (known?.verified) return known;
			throw Object.assign(new Error("Chess access check unavailable."), {
				statusCode: 503,
			});
		} finally {
			if (known) known.reporting -= bytes;
		}
		const timestamp = now();
		for (const [id, quota] of quotas)
			if (quota.resetAt <= timestamp) quotas.delete(id);
		const resetAt = Date.parse(claim.reset_at);
		if (
			!claim.allowed ||
			!Number.isSafeInteger(claim.used) ||
			!(resetAt > timestamp)
		) {
			if (known) known.verifiedUntil = 0;
			return null;
		}
		let quota = quotas.get(digest);
		if (quota?.resetAt !== resetAt) {
			quota = createQuota(resetAt);
			quotas.set(digest, quota);
		}
		// Overlapping replies can arrive out of order; the total only grows.
		quota.recorded = Math.max(quota.recorded, claim.used);
		quota.unlimited = claim.unlimited === true;
		quota.verifiedUntil = Math.min(resetAt, timestamp + 60000);
		return quota;
	}
	return { authorize };
}
