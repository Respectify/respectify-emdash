import { beforeEach, describe, expect, it } from "vitest";

import type { Decision } from "../src/decision.js";
import {
	SKIPPED_TTL_MS,
	VERDICT_TTL_MS,
	evaluateComment,
	type EvaluateDeps,
	type IArticleContext,
} from "../src/evaluate.js";
import {
	RespectifyApiError,
	type AccountStatus,
	type ApiErrorKind,
	type IRespectifyApi,
	type MegacallRequest,
	type MegacallResponse,
	type MegacallResult,
} from "../src/respectify-api.js";
import { DEFAULT_BEHAVIOUR, type Behaviour } from "../src/settings.js";
import type {
	CounterName,
	DailyCounters,
	ICounterStore,
	INoticeStore,
	IVerdictStore,
	Notice,
} from "../src/stores.js";
import { EMPTY_COUNTERS } from "../src/stores.js";

const NOW = Date.parse("2026-12-10T12:00:00.000Z");

const CLEAN: MegacallResult = {
	commentScore: {
		logical_fallacies: [],
		objectionable_phrases: [],
		negative_tone_phrases: [],
		toxicity_explanation: "",
		exceeds_tolerance: false,
		health_items: {},
	},
	spam: null,
	relevance: null,
	dogwhistle: null,
};

const RUDE: MegacallResult = {
	...CLEAN,
	commentScore: {
		logical_fallacies: [],
		objectionable_phrases: [{ quote: "idiots", explanation: "Insult", suggestedRewrite: "" }],
		negative_tone_phrases: [],
		toxicity_explanation: "",
		exceeds_tolerance: true,
		health_items: {},
	},
};

class FakeApi implements IRespectifyApi {
	calls: MegacallRequest[] = [];
	topics = 0;
	queue: Array<MegacallResult | RespectifyApiError> = [];
	token: string | null = null;

	async initTopicFromText(): Promise<string> {
		this.topics += 1;
		return `article-${this.topics}`;
	}

	async megacall(request: MegacallRequest): Promise<MegacallResponse> {
		this.calls.push(request);
		const next = this.queue.shift() ?? CLEAN;
		if (next instanceof RespectifyApiError) throw next;
		return { result: next, revisionToken: this.token };
	}

	async checkAccount(): Promise<AccountStatus> {
		return { active: true, status: null, planName: null };
	}
}

class FakeVerdicts implements IVerdictStore {
	records = new Map<string, { decision: Decision; expires: number }>();

	async get(key: string, now: number): Promise<Decision | null> {
		const record = this.records.get(key);
		return record && record.expires > now ? record.decision : null;
	}

	async put(key: string, decision: Decision, now: number, ttlMs: number): Promise<void> {
		this.records.set(key, { decision, expires: now + ttlMs });
	}

	async take(key: string, now: number): Promise<Decision | null> {
		const decision = await this.get(key, now);
		this.records.delete(key);
		return decision;
	}

	async deleteExpired(): Promise<number> {
		return 0;
	}
}

class FakeNotices implements INoticeStore {
	notice: Notice | null = null;
	paused = false;

	async get(): Promise<Notice | null> {
		return this.notice;
	}

	async record(kind: ApiErrorKind, now: number): Promise<void> {
		const at = new Date(now).toISOString();
		this.notice = { kind, since: at, lastSeen: at, count: 1 };
	}

	async clear(): Promise<void> {
		this.notice = null;
	}

	async isPaused(): Promise<boolean> {
		return this.paused;
	}
}

class FakeCounters implements ICounterStore {
	counts: DailyCounters = { ...EMPTY_COUNTERS };

	async bump(names: readonly CounterName[]): Promise<void> {
		for (const name of names) this.counts[name] += 1;
	}

	async today(): Promise<DailyCounters> {
		return this.counts;
	}
}

class FakeArticles implements IArticleContext {
	articleId: string | null = "article-1";
	invalidated = 0;

	async getArticleId(): Promise<string | null> {
		return this.articleId;
	}

	async invalidate(): Promise<void> {
		this.invalidated += 1;
		this.articleId = "article-2";
	}
}

const INPUT = {
	collection: "posts",
	contentId: "post-1",
	parentId: null,
	body: "The people against this are idiots.",
	revisionToken: null,
};

let api: FakeApi;
let verdicts: FakeVerdicts;
let notices: FakeNotices;
let counters: FakeCounters;
let articles: FakeArticles;

function deps(behaviour: Partial<Behaviour> = {}, now = NOW): EvaluateDeps {
	return {
		api,
		behaviour: { ...DEFAULT_BEHAVIOUR, ...behaviour },
		verdicts,
		notices,
		counters,
		articles,
		log: { info: () => {}, warn: () => {}, error: () => {} },
		now,
	};
}

beforeEach(() => {
	api = new FakeApi();
	verdicts = new FakeVerdicts();
	notices = new FakeNotices();
	counters = new FakeCounters();
	articles = new FakeArticles();
});

describe("evaluateComment", () => {
	it("asks Respectify once and stores the verdict", async () => {
		api.queue.push(RUDE);
		api.token = "tokentokentoken1234";
		const first = await evaluateComment(INPUT, deps());
		expect(first.decision.verdict).toBe("revise");
		expect(first.revisionToken).toBe("tokentokentoken1234");

		const again = await evaluateComment(INPUT, deps());
		expect(again.decision.verdict).toBe("revise");
		expect(api.calls).toHaveLength(1);
		expect(verdicts.records.get(first.key)?.expires).toBe(NOW + VERDICT_TTL_MS);
	});

	it("evaluates an edited comment afresh and passes the revision token on", async () => {
		api.queue.push(RUDE, CLEAN);
		await evaluateComment(INPUT, deps());
		const revised = await evaluateComment(
			{ ...INPUT, body: "The people against this may be mistaken.", revisionToken: "tokentokentoken1234" },
			deps(),
		);
		expect(revised.decision.verdict).toBe("pass");
		expect(api.calls).toHaveLength(2);
		expect(api.calls[1]?.revisionToken).toBe("tokentokentoken1234");
	});

	it("requests only the checks that are switched on", async () => {
		await evaluateComment(
			INPUT,
			deps({ checkSpam: false, checkRelevance: false, checkDogwhistles: false }),
		);
		expect(api.calls[0]).toMatchObject({
			runHealth: true,
			runSpam: false,
			runRelevance: false,
			runDogwhistle: false,
		});
	});

	it("makes no API call at all when every check is off", async () => {
		const evaluation = await evaluateComment(
			INPUT,
			deps({ checkHealth: false, checkSpam: false, checkRelevance: false, checkDogwhistles: false }),
		);
		expect(evaluation.decision.verdict).toBe("skipped");
		expect(api.calls).toHaveLength(0);
	});

	it("runs only the spam check when the entry gives no context", async () => {
		articles.articleId = null;
		await evaluateComment(INPUT, deps());
		expect(api.calls[0]).toMatchObject({
			articleId: null,
			runHealth: false,
			runSpam: true,
			runRelevance: false,
			runDogwhistle: false,
		});
	});

	it.each<ApiErrorKind>(["auth", "no_credit", "free_allowance_exhausted", "rate_limited", "server", "network"])(
		"fails open and records a notice on a %s failure",
		async (kind) => {
			api.queue.push(new RespectifyApiError(kind, null, "failed"));
			const evaluation = await evaluateComment(INPUT, deps());
			expect(evaluation.decision.verdict).toBe("skipped");
			expect(evaluation.decision.feedback).toBeNull();
			expect(notices.notice?.kind).toBe(kind);
			expect(counters.counts.skipped).toBe(1);
			expect(verdicts.records.get(evaluation.key)?.expires).toBe(NOW + SKIPPED_TTL_MS);
		},
	);

	it("fails open on an unexpected error", async () => {
		api.megacall = async () => {
			throw new TypeError("boom");
		};
		const evaluation = await evaluateComment(INPUT, deps());
		expect(evaluation.decision.verdict).toBe("skipped");
		expect(notices.notice?.kind).toBe("server");
	});

	it("does not call the API while a failure that will not fix itself is recent", async () => {
		notices.paused = true;
		const evaluation = await evaluateComment(INPUT, deps());
		expect(evaluation.decision.verdict).toBe("skipped");
		expect(api.calls).toHaveLength(0);
	});

	it("clears the notice after a successful check", async () => {
		await notices.record("server", NOW);
		await evaluateComment(INPUT, deps());
		expect(notices.notice).toBeNull();
	});

	it("holds the comment for a moderator when the revision limit is reached, without a notice", async () => {
		api.queue.push(new RespectifyApiError("revision_limit", 409, "limit"));
		const evaluation = await evaluateComment(INPUT, deps());
		expect(evaluation.decision.verdict).toBe("hold");
		expect(notices.notice).toBeNull();
	});

	it("makes a new article id and retries once when Respectify has forgotten the old one", async () => {
		api.queue.push(new RespectifyApiError("context_not_found", 400, "gone"), RUDE);
		const evaluation = await evaluateComment(INPUT, deps());
		expect(evaluation.decision.verdict).toBe("revise");
		expect(articles.invalidated).toBe(1);
		expect(api.calls.map((call) => call.articleId)).toEqual(["article-1", "article-2"]);
	});

	it("evaluates again once a stored verdict has expired", async () => {
		api.queue.push(RUDE, RUDE);
		await evaluateComment(INPUT, deps());
		await evaluateComment(INPUT, deps({}, NOW + VERDICT_TTL_MS + 1));
		expect(api.calls).toHaveLength(2);
	});
});
