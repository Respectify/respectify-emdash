/**
 * The plugin's own state: verdict records, rate-limit buckets, the fail-open
 * notice, daily counters and cached article ids. Everything lives in the
 * plugin-scoped storage and KV that EmDash provides.
 */

import type { KVAccess, StorageCollection } from "emdash";

import type { Decision } from "./decision.js";
import type { ApiErrorKind } from "./respectify-api.js";

const CAS_ATTEMPTS = 4;

/** Hex SHA-256 of the given parts, joined so no part can run into the next. */
export async function sha256Hex(parts: readonly string[]): Promise<string> {
	const data = new TextEncoder().encode(parts.map((p) => `${p.length}:${p}`).join("|"));
	const digest = await crypto.subtle.digest("SHA-256", data);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The key a comment's verdict is stored under. Any edit to the comment changes it. */
export function commentKey(
	collection: string,
	contentId: string,
	parentId: string | null,
	body: string,
): Promise<string> {
	return sha256Hex([collection, contentId, parentId ?? "", body.trim()]);
}

// ── Verdicts ─────────────────────────────────────────────────────────────────

export interface VerdictRecord {
	decision: Decision;
	expiresAt: string;
}

export interface IVerdictStore {
	get(key: string, now: number): Promise<Decision | null>;
	put(key: string, decision: Decision, now: number, ttlMs: number): Promise<void>;
	/** Returns and removes the record, so one check covers one submission. */
	take(key: string, now: number): Promise<Decision | null>;
	deleteExpired(now: number): Promise<number>;
}

export class VerdictStore implements IVerdictStore {
	readonly #records: StorageCollection<VerdictRecord>;

	constructor(records: StorageCollection<VerdictRecord>) {
		this.#records = records;
	}

	async get(key: string, now: number): Promise<Decision | null> {
		const record = await this.#records.get(key);
		if (!record || Date.parse(record.expiresAt) <= now) return null;
		return record.decision;
	}

	async put(key: string, decision: Decision, now: number, ttlMs: number): Promise<void> {
		await this.#records.put(key, {
			decision,
			expiresAt: new Date(now + ttlMs).toISOString(),
		});
	}

	async take(key: string, now: number): Promise<Decision | null> {
		const decision = await this.get(key, now);
		if (decision) await this.#records.delete(key);
		return decision;
	}

	async deleteExpired(now: number): Promise<number> {
		return deleteExpired(this.#records, now);
	}
}

async function deleteExpired<T>(records: StorageCollection<T>, now: number): Promise<number> {
	let deleted = 0;
	for (let page = 0; page < 20; page++) {
		const result = await records.query({
			where: { expiresAt: { lte: new Date(now).toISOString() } },
			limit: 100,
		});
		if (result.items.length === 0) break;
		deleted += await records.deleteMany(result.items.map((item) => item.id));
		if (!result.hasMore) break;
	}
	return deleted;
}

// ── Rate limiting ────────────────────────────────────────────────────────────

export interface RateBucket {
	count: number;
	expiresAt: string;
}

export interface RateLimitRule {
	/** Bucket name, for example `visitor` or `post`. */
	scope: string;
	key: string;
	limit: number;
	windowMs: number;
}

export interface IRateLimiter {
	/** Counts one use against every rule. False when any rule is over its limit. */
	allow(rules: readonly RateLimitRule[], now: number): Promise<boolean>;
	deleteExpired(now: number): Promise<number>;
}

export class RateLimiter implements IRateLimiter {
	readonly #buckets: StorageCollection<RateBucket>;

	constructor(buckets: StorageCollection<RateBucket>) {
		this.#buckets = buckets;
	}

	async allow(rules: readonly RateLimitRule[], now: number): Promise<boolean> {
		let allowed = true;
		for (const rule of rules) {
			if (!(await this.#count(rule, now))) allowed = false;
		}
		return allowed;
	}

	async #count(rule: RateLimitRule, now: number): Promise<boolean> {
		const windowStart = Math.floor(now / rule.windowMs) * rule.windowMs;
		const id = `${rule.scope}:${rule.key}:${windowStart}`;
		const expiresAt = new Date(windowStart + rule.windowMs).toISOString();

		for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
			const current = await this.#buckets.getVersioned(id);
			const count = current?.value.count ?? 0;
			if (count >= rule.limit) return false;
			const written = await this.#buckets.compareAndSet(id, current?.revision ?? null, {
				count: count + 1,
				expiresAt,
			});
			if (written.applied) return true;
		}
		// Too much contention to count reliably: refuse, so the limit holds.
		return false;
	}

	async deleteExpired(now: number): Promise<number> {
		return deleteExpired(this.#buckets, now);
	}
}

// ── Fail-open notice ─────────────────────────────────────────────────────────

export interface Notice {
	kind: ApiErrorKind;
	since: string;
	lastSeen: string;
	count: number;
}

/** How long a failure that will not fix itself stops further API calls. */
const PAUSE_MS: Partial<Record<ApiErrorKind, number>> = {
	auth: 5 * 60_000,
	no_credit: 5 * 60_000,
	free_allowance_exhausted: 5 * 60_000,
	rate_limited: 30_000,
};

export interface INoticeStore {
	get(): Promise<Notice | null>;
	record(kind: ApiErrorKind, now: number): Promise<void>;
	clear(): Promise<void>;
	/** True while a recent failure means another call would fail the same way. */
	isPaused(now: number): Promise<boolean>;
}

const KV_NOTICE = "state:notice";

export class NoticeStore implements INoticeStore {
	readonly #kv: KVAccess;

	constructor(kv: KVAccess) {
		this.#kv = kv;
	}

	get(): Promise<Notice | null> {
		return this.#kv.get<Notice>(KV_NOTICE);
	}

	async record(kind: ApiErrorKind, now: number): Promise<void> {
		const current = await this.get();
		const at = new Date(now).toISOString();
		const sameKind = current?.kind === kind;
		await this.#kv.set(KV_NOTICE, {
			kind,
			since: sameKind && current ? current.since : at,
			lastSeen: at,
			count: sameKind && current ? current.count + 1 : 1,
		} satisfies Notice);
	}

	async clear(): Promise<void> {
		if (await this.get()) await this.#kv.delete(KV_NOTICE);
	}

	async isPaused(now: number): Promise<boolean> {
		const notice = await this.get();
		if (!notice) return false;
		const pause = PAUSE_MS[notice.kind];
		return pause !== undefined && now - Date.parse(notice.lastSeen) < pause;
	}
}

// ── Daily counters ───────────────────────────────────────────────────────────

export type CounterName = "checked" | "passed" | "revised" | "held" | "spam" | "skipped";

export type DailyCounters = Record<CounterName, number>;

export const EMPTY_COUNTERS: DailyCounters = {
	checked: 0,
	passed: 0,
	revised: 0,
	held: 0,
	spam: 0,
	skipped: 0,
};

export interface ICounterStore {
	bump(names: readonly CounterName[], now: number): Promise<void>;
	today(now: number): Promise<DailyCounters>;
}

function dayKey(now: number): string {
	return `stats:${new Date(now).toISOString().slice(0, 10)}`;
}

export class CounterStore implements ICounterStore {
	readonly #kv: KVAccess;

	constructor(kv: KVAccess) {
		this.#kv = kv;
	}

	async bump(names: readonly CounterName[], now: number): Promise<void> {
		const key = dayKey(now);
		for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
			const current = await this.#kv.getVersioned<DailyCounters>(key);
			const next: DailyCounters = { ...EMPTY_COUNTERS, ...current?.value };
			for (const name of names) next[name] += 1;
			const written = await this.#kv.compareAndSet(key, current?.revision ?? null, next);
			if (written.applied) return;
		}
		// Counters are informational; a lost increment is acceptable.
	}

	async today(now: number): Promise<DailyCounters> {
		return { ...EMPTY_COUNTERS, ...(await this.#kv.get<DailyCounters>(dayKey(now))) };
	}
}

// ── Cached article ids ───────────────────────────────────────────────────────

export interface CachedArticle {
	articleId: string;
	/** The entry's `updatedAt` when the id was made; an edit makes it stale. */
	updatedAt: string;
	/** The Respectify account the id belongs to; another account cannot use it. */
	account: string;
}

export interface IArticleCache {
	get(collection: string, contentId: string): Promise<CachedArticle | null>;
	set(collection: string, contentId: string, value: CachedArticle): Promise<void>;
	delete(collection: string, contentId: string): Promise<void>;
}

const ARTICLE_PREFIX = "article:";

export class ArticleCache implements IArticleCache {
	readonly #kv: KVAccess;

	constructor(kv: KVAccess) {
		this.#kv = kv;
	}

	#key(collection: string, contentId: string): string {
		return `${ARTICLE_PREFIX}${collection}:${contentId}`;
	}

	get(collection: string, contentId: string): Promise<CachedArticle | null> {
		return this.#kv.get<CachedArticle>(this.#key(collection, contentId));
	}

	set(collection: string, contentId: string, value: CachedArticle): Promise<void> {
		return this.#kv.set(this.#key(collection, contentId), value);
	}

	async delete(collection: string, contentId: string): Promise<void> {
		await this.#kv.delete(this.#key(collection, contentId));
	}
}

// ── Visitor salt ─────────────────────────────────────────────────────────────

const KV_SALT = "state:salt";

/** A random per-site value mixed into visitor hashes, so they mean nothing elsewhere. */
export async function getSalt(kv: KVAccess): Promise<string> {
	const existing = await kv.get<string>(KV_SALT);
	if (existing) return existing;
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	const salt = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	const written = await kv.compareAndSet(KV_SALT, null, salt);
	if (written.applied) return salt;
	return (await kv.get<string>(KV_SALT)) ?? salt;
}
