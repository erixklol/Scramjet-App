import { createHash, randomUUID } from "node:crypto";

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
	instance = randomUUID(),
	limit = CHESS_HOURLY_BYTES,
} = {}) {
	const quotas = new Map();
	let endpoint;
	try {
		const url = new URL(dbUrl);
		if (url.protocol === "https:" && !url.username && !url.password && dbKey)
			endpoint = new URL("/rest/v1/rpc/chess_access_claim", url);
	} catch {
		/* fail closed until configured */
	}
	return {
		async authorize(key) {
			if (!endpoint || typeof key !== "string" || !keyPattern.test(key))
				return null;
			try {
				const digest = createHash("sha256").update(key).digest("hex");
				const response = await fetchImpl(endpoint, {
					method: "POST",
					headers: {
						apikey: dbKey,
						"content-type": "application/json",
						...(dbKey.startsWith("eyJ")
							? { authorization: `Bearer ${dbKey}` }
							: {}),
					},
					body: JSON.stringify({ p_digest: digest, p_instance: instance }),
					signal: AbortSignal.timeout(5000),
				});
				if (!response.ok) return null;
				const claim = await response.json();
				const timestamp = now();
				for (const [id, quota] of quotas)
					if (quota.resetAt <= timestamp) quotas.delete(id);
				const resetAt = Date.parse(claim?.reset_at);
				if (
					claim?.allowed !== true ||
					typeof claim.id !== "string" ||
					!(resetAt > timestamp)
				)
					return null;
				let quota = quotas.get(claim.id);
				if (!quota || quota.resetAt !== resetAt) {
					let used = 0;
					quota = {
						resetAt,
						verifiedUntil: 0,
						get remaining() {
							return Math.max(0, limit - used);
						},
						get available() {
							return (
								now() < this.resetAt &&
								now() < this.verifiedUntil &&
								used < limit
							);
						},
						charge(bytes) {
							if (!this.available || !Number.isSafeInteger(bytes) || bytes < 0)
								return false;
							if (bytes > this.remaining) {
								used = limit;
								return false;
							}
							used += bytes;
							return true;
						},
					};
					quotas.set(claim.id, quota);
				}
				quota.verifiedUntil = Math.min(resetAt, timestamp + 60000);
				return quota;
			} catch {
				return null;
			}
		},
	};
}
