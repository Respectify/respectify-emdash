/**
 * Evaluates one comment: reuses a stored verdict if there is one, otherwise
 * asks Respectify, and fails open when Respectify cannot answer.
 */

import { decide, type Decision } from "./decision.js";
import { RespectifyApiError, type IRespectifyApi } from "./respectify-api.js";
import { anyCheckEnabled, needsArticleContext, type Behaviour } from "./settings.js";
import {
	commentKey,
	type CounterName,
	type ICounterStore,
	type INoticeStore,
	type IVerdictStore,
} from "./stores.js";

/** Long enough to edit and resubmit; short enough that stale verdicts do not pile up. */
export const VERDICT_TTL_MS = 15 * 60_000;
/** A skipped check is remembered briefly so the server does not retry at once. */
export const SKIPPED_TTL_MS = 60_000;

export interface ILogger {
	info(message: string, data?: unknown): void;
	warn(message: string, data?: unknown): void;
	error(message: string, data?: unknown): void;
}

/** Supplies the Respectify article id that gives a comment its context. */
export interface IArticleContext {
	/** Null when the entry is not public or has no text to give as context. */
	getArticleId(collection: string, contentId: string): Promise<string | null>;
	invalidate(collection: string, contentId: string): Promise<void>;
}

export interface EvaluateInput {
	collection: string;
	contentId: string;
	parentId: string | null;
	body: string;
	revisionToken: string | null;
}

export interface EvaluateDeps {
	api: IRespectifyApi;
	behaviour: Behaviour;
	verdicts: IVerdictStore;
	notices: INoticeStore;
	counters: ICounterStore;
	articles: IArticleContext;
	log: ILogger;
	now: number;
}

export interface Evaluation {
	decision: Decision;
	/** The key the verdict is stored under. */
	key: string;
	revisionToken: string | null;
}

const SKIPPED: Decision = { verdict: "skipped", reason: "Respectify: not checked", feedback: null };

const COUNTER_FOR: Record<Decision["verdict"], CounterName> = {
	pass: "passed",
	revise: "revised",
	hold: "held",
	spam: "spam",
	skipped: "skipped",
};

async function callApi(
	input: EvaluateInput,
	deps: EvaluateDeps,
): Promise<{ decision: Decision; revisionToken: string | null }> {
	const { api, behaviour, articles } = deps;
	let articleId: string | null = null;
	if (needsArticleContext(behaviour)) {
		articleId = await articles.getArticleId(input.collection, input.contentId);
	}

	// Without article context only the spam check can run.
	const withContext = articleId !== null;
	const request = {
		comment: input.body,
		articleId,
		runHealth: behaviour.checkHealth && withContext,
		runSpam: behaviour.checkSpam,
		runRelevance: behaviour.checkRelevance && withContext,
		runDogwhistle: behaviour.checkDogwhistles && withContext,
		bannedTopics: behaviour.bannedTopics,
		sensitiveTopics: behaviour.sensitiveTopics,
		tolerances: behaviour.tolerances,
		revisionToken: input.revisionToken,
	};
	if (!request.runHealth && !request.runSpam && !request.runRelevance && !request.runDogwhistle) {
		return { decision: SKIPPED, revisionToken: null };
	}

	try {
		const response = await api.megacall(request);
		return {
			decision: decide(response.result, behaviour),
			revisionToken: response.revisionToken,
		};
	} catch (error) {
		if (!(error instanceof RespectifyApiError) || error.kind !== "context_not_found" || !articleId) {
			throw error;
		}
		// The stored article id has expired on Respectify's side: make a new one and try once more.
		await articles.invalidate(input.collection, input.contentId);
		const fresh = await articles.getArticleId(input.collection, input.contentId);
		if (!fresh) throw error;
		const response = await api.megacall({ ...request, articleId: fresh });
		return {
			decision: decide(response.result, behaviour),
			revisionToken: response.revisionToken,
		};
	}
}

export async function evaluateComment(
	input: EvaluateInput,
	deps: EvaluateDeps,
): Promise<Evaluation> {
	const { verdicts, notices, counters, behaviour, log, now } = deps;
	const key = await commentKey(input.collection, input.contentId, input.parentId, input.body);

	const stored = await verdicts.get(key, now);
	if (stored) return { decision: stored, key, revisionToken: input.revisionToken };

	if (!anyCheckEnabled(behaviour) || (await notices.isPaused(now))) {
		return { decision: SKIPPED, key, revisionToken: null };
	}

	let decision: Decision;
	let revisionToken: string | null = null;
	try {
		const outcome = await callApi(input, deps);
		decision = outcome.decision;
		revisionToken = outcome.revisionToken;
		if (decision.verdict !== "skipped") await notices.clear();
	} catch (error) {
		if (error instanceof RespectifyApiError && error.kind === "revision_limit") {
			// The commenter has used every attempt the free plan allows for this comment.
			decision = {
				verdict: "hold",
				reason: "Respectify: revision limit reached",
				feedback: null,
			};
		} else {
			const kind = error instanceof RespectifyApiError ? error.kind : "server";
			log.warn("Respectify check failed; letting the comment through", { kind });
			await notices.record(kind, now);
			decision = SKIPPED;
		}
	}

	const ttl = decision.verdict === "skipped" ? SKIPPED_TTL_MS : VERDICT_TTL_MS;
	await verdicts.put(key, decision, now, ttl);
	await counters.bump(["checked", COUNTER_FOR[decision.verdict]], now);
	return { decision, key, revisionToken };
}
