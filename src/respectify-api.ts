/**
 * A small client for the three Respectify endpoints this plugin uses.
 *
 * It takes the fetch function as a dependency because sandboxed plugin code
 * may only reach the network through `ctx.http.fetch`.
 */

import type { Tolerances } from "./settings.js";

export const RESPECTIFY_HOST = "app.respectify.ai";
export const RESPECTIFY_BASE_URL = `https://${RESPECTIFY_HOST}/v0.2`;
export const RESPECTIFY_BILLING_URL = "https://respectify.ai/dashboard/billing";

const REVISION_TOKEN_HEADER = "X-Respectify-Revision-Token";
const REVISION_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const REQUEST_TIMEOUT_MS = 20_000;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface Finding {
	quote: string;
	explanation: string;
	suggestedRewrite: string;
}

export interface HealthItemScore {
	is_acceptable: boolean;
}

export interface CommentScore {
	logical_fallacies: Finding[];
	objectionable_phrases: Finding[];
	negative_tone_phrases: Finding[];
	toxicity_explanation: string;
	exceeds_tolerance: boolean;
	health_items: Record<string, HealthItemScore>;
}

export interface SpamCheck {
	is_spam: boolean;
	suspected_spam: boolean;
	reasoning: string;
	suggestion: string;
}

export interface RelevanceCheck {
	on_topic: boolean;
	on_topic_reasoning: string;
	banned_topics: string[];
	banned_topics_reasoning: string;
}

export interface DogwhistleCheck {
	detected: boolean;
	reasoning: string;
	terms: string[];
}

export interface MegacallResult {
	commentScore: CommentScore | null;
	spam: SpamCheck | null;
	relevance: RelevanceCheck | null;
	dogwhistle: DogwhistleCheck | null;
}

export interface MegacallRequest {
	comment: string;
	articleId: string | null;
	runHealth: boolean;
	runSpam: boolean;
	runRelevance: boolean;
	runDogwhistle: boolean;
	bannedTopics: string[];
	sensitiveTopics: string[];
	tolerances: Tolerances;
	revisionToken: string | null;
}

export interface MegacallResponse {
	result: MegacallResult;
	revisionToken: string | null;
}

export interface AccountStatus {
	active: boolean;
	status: string | null;
	planName: string | null;
}

export type ApiErrorKind =
	| "auth"
	| "no_credit"
	| "free_allowance_exhausted"
	| "revision_limit"
	| "rate_limited"
	| "context_not_found"
	| "server"
	| "network";

/** An API failure, classified so callers can decide how to fail open. */
export class RespectifyApiError extends Error {
	readonly kind: ApiErrorKind;
	readonly status: number | null;

	constructor(kind: ApiErrorKind, status: number | null, message: string) {
		super(message);
		this.name = "RespectifyApiError";
		this.kind = kind;
		this.status = status;
	}
}

export interface IRespectifyApi {
	initTopicFromText(text: string): Promise<string>;
	megacall(request: MegacallRequest): Promise<MegacallResponse>;
	checkAccount(): Promise<AccountStatus>;
}

export function isValidRevisionToken(value: unknown): value is string {
	return typeof value === "string" && REVISION_TOKEN_RE.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function strList(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function findings(value: unknown, quoteKey: string): Finding[] {
	if (!Array.isArray(value)) return [];
	return value.filter(isRecord).map((item) => ({
		quote: str(item[quoteKey]),
		explanation: str(item.explanation),
		suggestedRewrite: str(item.suggested_rewrite),
	}));
}

function parseCommentScore(value: unknown): CommentScore | null {
	if (!isRecord(value)) return null;
	const healthItems: Record<string, HealthItemScore> = {};
	if (isRecord(value.health_items)) {
		for (const [name, item] of Object.entries(value.health_items)) {
			if (isRecord(item)) healthItems[name] = { is_acceptable: item.is_acceptable !== false };
		}
	}
	return {
		logical_fallacies: findings(value.logical_fallacies, "quoted_logical_fallacy_example"),
		objectionable_phrases: findings(value.objectionable_phrases, "quoted_objectionable_phrase"),
		negative_tone_phrases: findings(value.negative_tone_phrases, "quoted_negative_tone_phrase"),
		toxicity_explanation: str(value.toxicity_explanation),
		exceeds_tolerance: value.exceeds_tolerance === true,
		health_items: healthItems,
	};
}

function parseSpam(value: unknown): SpamCheck | null {
	if (!isRecord(value)) return null;
	return {
		is_spam: value.is_spam === true,
		suspected_spam: value.suspected_spam === true,
		reasoning: str(value.reasoning),
		suggestion: str(value.suggestion),
	};
}

function parseRelevance(value: unknown): RelevanceCheck | null {
	if (!isRecord(value)) return null;
	const onTopic = isRecord(value.on_topic) ? value.on_topic : {};
	const banned = isRecord(value.banned_topics) ? value.banned_topics : {};
	return {
		on_topic: onTopic.on_topic !== false,
		on_topic_reasoning: str(onTopic.reasoning),
		banned_topics: strList(banned.banned_topics),
		banned_topics_reasoning: str(banned.reasoning),
	};
}

function parseDogwhistle(value: unknown): DogwhistleCheck | null {
	if (!isRecord(value)) return null;
	const detection = isRecord(value.detection) ? value.detection : {};
	const details = isRecord(value.details) ? value.details : {};
	return {
		detected: detection.dogwhistles_detected === true,
		reasoning: str(detection.reasoning),
		terms: strList(details.dogwhistle_terms),
	};
}

export function parseMegacallResult(body: unknown): MegacallResult {
	const record = isRecord(body) ? body : {};
	return {
		commentScore: parseCommentScore(record.comment_score),
		spam: parseSpam(record.spam_check),
		relevance: parseRelevance(record.relevance_check),
		dogwhistle: parseDogwhistle(record.dogwhistle_check),
	};
}

/** Classifies a failed response. The body is read only for its error code. */
export function classifyFailure(status: number, body: unknown): ApiErrorKind {
	const record = isRecord(body) ? body : {};
	const code = str(record.error_code);
	const text = `${str(record.error)} ${str(record.message)} ${str(record.detail)}`.toLowerCase();
	if (status === 401 || status === 403) return "auth";
	if (status === 402) return code === "free_allowance_exhausted" ? code : "no_credit";
	if (status === 409) return "revision_limit";
	if (status === 429) return "rate_limited";
	if (status === 400 && text.includes("article context not found")) return "context_not_found";
	return "server";
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new RespectifyApiError("network", null, "Respectify request timed out"));
		}, ms);
		work.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

export class RespectifyApi implements IRespectifyApi {
	readonly #fetch: FetchLike;
	readonly #email: string;
	readonly #apiKey: string;

	constructor(fetchFn: FetchLike, email: string, apiKey: string) {
		this.#fetch = fetchFn;
		this.#email = email;
		this.#apiKey = apiKey;
	}

	async #request(
		method: "GET" | "POST",
		endpoint: string,
		body: Record<string, unknown> | null,
		revisionToken: string | null,
	): Promise<{ body: unknown; revisionToken: string | null }> {
		const headers: Record<string, string> = {
			"X-User-Email": this.#email,
			"X-API-Key": this.#apiKey,
			Accept: "application/json",
		};
		if (body) headers["Content-Type"] = "application/json";
		if (revisionToken) headers[REVISION_TOKEN_HEADER] = revisionToken;

		let response: Response;
		try {
			response = await withTimeout(
				this.#fetch(`${RESPECTIFY_BASE_URL}/${endpoint}`, {
					method,
					headers,
					body: body ? JSON.stringify(body) : undefined,
				}),
				REQUEST_TIMEOUT_MS,
			);
		} catch (error) {
			if (error instanceof RespectifyApiError) throw error;
			throw new RespectifyApiError("network", null, "Could not reach Respectify");
		}

		let parsed: unknown = null;
		try {
			parsed = await response.json();
		} catch {
			parsed = null;
		}

		if (!response.ok) {
			const kind = classifyFailure(response.status, parsed);
			throw new RespectifyApiError(kind, response.status, `Respectify returned ${response.status}`);
		}

		const token = response.headers.get(REVISION_TOKEN_HEADER);
		return { body: parsed, revisionToken: isValidRevisionToken(token) ? token : null };
	}

	async initTopicFromText(text: string): Promise<string> {
		const { body } = await this.#request("POST", "inittopic", { text }, null);
		const articleId = isRecord(body) ? str(body.article_id) : "";
		if (!articleId) throw new RespectifyApiError("server", null, "No article id returned");
		return articleId;
	}

	async megacall(request: MegacallRequest): Promise<MegacallResponse> {
		const body: Record<string, unknown> = {
			comment: request.comment,
			run_spam_check: request.runSpam,
			run_relevance_check: request.runRelevance,
			run_comment_score: request.runHealth,
			run_dogwhistle_check: request.runDogwhistle,
		};
		if (request.articleId) body.article_context_id = request.articleId;
		if (request.runHealth) body.tolerances = request.tolerances;
		if (request.runRelevance && request.bannedTopics.length > 0) {
			body.banned_topics = request.bannedTopics;
		}
		if (request.runDogwhistle && request.sensitiveTopics.length > 0) {
			body.sensitive_topics = request.sensitiveTopics;
		}
		const response = await this.#request("POST", "megacall", body, request.revisionToken);
		return {
			result: parseMegacallResult(response.body),
			revisionToken: response.revisionToken,
		};
	}

	async checkAccount(): Promise<AccountStatus> {
		const { body } = await this.#request("GET", "usercheck", null, null);
		const record = isRecord(body) ? body : {};
		return {
			active: record.active === true,
			status: typeof record.status === "string" ? record.status : null,
			planName: typeof record.plan_name === "string" ? record.plan_name : null,
		};
	}
}
