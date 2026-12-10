import { describe, expect, it } from "vitest";

import { parseFreePlanUsage } from "../src/admin.js";
import { classifyFailure, isValidRevisionToken, parseMegacallResult } from "../src/respectify-api.js";
import {
	DEFAULT_BEHAVIOUR,
	DEFAULT_TOLERANCES,
	FLOORED_ITEMS,
	behaviourSchema,
	credentialsSchema,
	loadBehaviour,
	parseTopicLines,
} from "../src/settings.js";

function settingsWith(value: unknown) {
	return { settings: { get: async () => value } } as unknown as Parameters<typeof loadBehaviour>[0];
}

describe("behaviour settings", () => {
	it("defaults every check on, every level to Standard and the backstop to hold", () => {
		expect(DEFAULT_BEHAVIOUR).toMatchObject({
			checkHealth: true,
			checkSpam: true,
			checkRelevance: true,
			checkDogwhistles: true,
			offTopic: "allow",
			backstop: "hold",
			tolerances: DEFAULT_TOLERANCES,
		});
	});

	it.each(FLOORED_ITEMS)("refuses to set %s looser than Standard", (item) => {
		for (const level of ["off", "permissive", "relaxed"]) {
			const parsed = behaviourSchema.safeParse({
				tolerances: { ...DEFAULT_TOLERANCES, [item]: level },
			});
			expect(parsed.success).toBe(false);
		}
		expect(
			behaviourSchema.safeParse({ tolerances: { ...DEFAULT_TOLERANCES, [item]: "zero_tolerance" } })
				.success,
		).toBe(true);
	});

	it("lets a tunable category be turned off", () => {
		const parsed = behaviourSchema.safeParse({
			tolerances: { ...DEFAULT_TOLERANCES, profanity: "off" },
		});
		expect(parsed.success).toBe(true);
	});

	it("rejects an unknown level", () => {
		expect(
			behaviourSchema.safeParse({ tolerances: { ...DEFAULT_TOLERANCES, insult: "lenient" } }).success,
		).toBe(false);
	});

	it("falls back to the defaults when the stored value is invalid", async () => {
		const tampered = { tolerances: { ...DEFAULT_TOLERANCES, threat: "off" } };
		await expect(loadBehaviour(settingsWith(tampered))).resolves.toEqual(DEFAULT_BEHAVIOUR);
		await expect(loadBehaviour(settingsWith(null))).resolves.toEqual(DEFAULT_BEHAVIOUR);
	});

	it("splits topics one per line and drops blanks", () => {
		expect(parseTopicLines(" crypto \r\n\n US politics after 1970\n")).toEqual([
			"crypto",
			"US politics after 1970",
		]);
		expect(parseTopicLines(undefined)).toEqual([]);
	});

	it("requires a real email and a key", () => {
		expect(credentialsSchema.safeParse({ email: "not-an-email", apiKey: "abcdefgh" }).success).toBe(false);
		expect(credentialsSchema.safeParse({ email: "a@example.com", apiKey: "" }).success).toBe(false);
		expect(credentialsSchema.safeParse({ email: "a@example.com", apiKey: "abcdefgh" }).success).toBe(true);
	});
});

describe("API response handling", () => {
	it("classifies failures", () => {
		expect(classifyFailure(401, {})).toBe("auth");
		expect(classifyFailure(402, { error_code: "free_allowance_exhausted" })).toBe(
			"free_allowance_exhausted",
		);
		expect(classifyFailure(402, {})).toBe("no_credit");
		expect(classifyFailure(409, { error_code: "revision_limit_reached" })).toBe("revision_limit");
		expect(classifyFailure(429, {})).toBe("rate_limited");
		expect(classifyFailure(400, { error: "Article context not found" })).toBe("context_not_found");
		expect(classifyFailure(400, { error: "Bad tolerance" })).toBe("server");
		expect(classifyFailure(503, null)).toBe("server");
	});

	it("accepts only well-formed revision tokens", () => {
		expect(isValidRevisionToken("abcDEF123_-abcDEF123")).toBe(true);
		expect(isValidRevisionToken("short")).toBe(false);
		expect(isValidRevisionToken("has spaces in it and is long")).toBe(false);
		expect(isValidRevisionToken(null)).toBe(false);
	});

	it("reads a megacall result and treats unrequested checks as absent", () => {
		const parsed = parseMegacallResult({
			comment_score: {
				objectionable_phrases: [
					{ quoted_objectionable_phrase: "idiots", explanation: "Insult", suggested_rewrite: "" },
				],
				exceeds_tolerance: true,
				health_items: { quality: { score: 2, minimum: 3, is_acceptable: false } },
			},
			spam_check: null,
			relevance_check: null,
			dogwhistle_check: null,
		});
		expect(parsed.spam).toBeNull();
		expect(parsed.relevance).toBeNull();
		expect(parsed.commentScore?.exceeds_tolerance).toBe(true);
		expect(parsed.commentScore?.objectionable_phrases[0]?.quote).toBe("idiots");
		expect(parsed.commentScore?.health_items.quality?.is_acceptable).toBe(false);
	});

	it("survives a malformed body", () => {
		expect(parseMegacallResult("nonsense")).toEqual({
			commentScore: null,
			spam: null,
			relevance: null,
			dogwhistle: null,
		});
	});
});

describe("free plan usage", () => {
	it("reads the numbers out of the plan text", () => {
		expect(parseFreePlanUsage("Free plan: 37 of 200 comments used")).toEqual({ used: 37, total: 200 });
		expect(parseFreePlanUsage("Free plan used up: all 200 comments used")).toEqual({
			used: 200,
			total: 200,
		});
		expect(parseFreePlanUsage("Credit Balance: $12.34")).toBeNull();
		expect(parseFreePlanUsage(null)).toBeNull();
	});
});
