import { describe, expect, it } from "vitest";

import { decide } from "../src/decision.js";
import type { CommentScore, MegacallResult } from "../src/respectify-api.js";
import { DEFAULT_BEHAVIOUR, type Behaviour } from "../src/settings.js";

const CLEAN_SCORE: CommentScore = {
	logical_fallacies: [],
	objectionable_phrases: [],
	negative_tone_phrases: [],
	toxicity_explanation: "",
	exceeds_tolerance: false,
	health_items: {},
};

function result(overrides: Partial<MegacallResult> = {}): MegacallResult {
	return { commentScore: CLEAN_SCORE, spam: null, relevance: null, dogwhistle: null, ...overrides };
}

function behaviour(overrides: Partial<Behaviour> = {}): Behaviour {
	return { ...DEFAULT_BEHAVIOUR, ...overrides };
}

const RUDE: CommentScore = {
	...CLEAN_SCORE,
	exceeds_tolerance: true,
	objectionable_phrases: [
		{ quote: "idiots", explanation: "A direct insult.\n\nIt shuts people out.", suggestedRewrite: "people who disagree" },
	],
};

describe("decide", () => {
	it("passes a clean comment", () => {
		expect(decide(result(), behaviour())).toEqual({
			verdict: "pass",
			reason: "Respectify: passed",
			feedback: null,
		});
	});

	it("asks for a revision, quoting the commenter's words, when health exceeds tolerance", () => {
		const decision = decide(result({ commentScore: RUDE }), behaviour());
		expect(decision.verdict).toBe("revise");
		expect(decision.feedback).toEqual({
			summary: "Your comment will be read by others as rude.",
			items: [
				{
					quote: "idiots",
					paragraphs: ["A direct insult.", "It shuts people out."],
					suggestion: "people who disagree",
				},
			],
		});
	});

	it("ignores a health result when the health check is switched off", () => {
		expect(decide(result({ commentScore: RUDE }), behaviour({ checkHealth: false })).verdict).toBe(
			"pass",
		);
	});

	it("falls back to the low-effort and quality messages when there are no quoted findings", () => {
		const lowEffort = decide(
			result({
				commentScore: {
					...CLEAN_SCORE,
					exceeds_tolerance: true,
					health_items: { low_effort: { is_acceptable: false } },
				},
			}),
			behaviour(),
		);
		expect(lowEffort.feedback?.summary).toBe("Your comment doesn't add much to the discussion.");

		const hostile = decide(
			result({
				commentScore: { ...CLEAN_SCORE, exceeds_tolerance: true, toxicity_explanation: "Reads as an attack." },
			}),
			behaviour(),
		);
		expect(hostile.feedback).toEqual({
			summary: "Your comment may come across as hostile to others.",
			items: [{ paragraphs: ["Reads as an attack."] }],
		});
	});

	it("marks certain spam as spam and gives no feedback", () => {
		const decision = decide(
			result({
				commentScore: RUDE,
				spam: { is_spam: true, suspected_spam: false, reasoning: "Link farm", suggestion: "" },
			}),
			behaviour(),
		);
		expect(decision).toEqual({ verdict: "spam", reason: "Respectify: spam", feedback: null });
	});

	it("sends suspected spam back with the suggestion instead of marking it spam", () => {
		const decision = decide(
			result({
				spam: { is_spam: false, suspected_spam: true, reasoning: "", suggestion: "Remove the link." },
			}),
			behaviour(),
		);
		expect(decision.verdict).toBe("revise");
		expect(decision.feedback?.items).toEqual([{ paragraphs: ["Remove the link."] }]);
	});

	it("ignores spam results when the spam check is switched off", () => {
		const decision = decide(
			result({ spam: { is_spam: true, suspected_spam: false, reasoning: "", suggestion: "" } }),
			behaviour({ checkSpam: false }),
		);
		expect(decision.verdict).toBe("pass");
	});

	it("allows off-topic comments by default and sends them back when configured", () => {
		const offTopic = result({
			relevance: {
				on_topic: false,
				on_topic_reasoning: "About football, not bins.",
				banned_topics: [],
				banned_topics_reasoning: "",
			},
		});
		expect(decide(offTopic, behaviour()).verdict).toBe("pass");
		const strict = decide(offTopic, behaviour({ offTopic: "revise" }));
		expect(strict.verdict).toBe("revise");
		expect(strict.feedback?.summary).toBe("Your comment doesn't seem to relate to the article.");
	});

	it("sends back a comment on an undesired topic only when the site listed topics", () => {
		const banned = result({
			relevance: {
				on_topic: true,
				on_topic_reasoning: "",
				banned_topics: ["crypto"],
				banned_topics_reasoning: "Promotes a coin.",
			},
		});
		expect(decide(banned, behaviour()).verdict).toBe("pass");
		expect(decide(banned, behaviour({ bannedTopics: ["crypto"] })).verdict).toBe("revise");
	});

	it("sends back a detected dogwhistle and lists the terms", () => {
		const decision = decide(
			result({ dogwhistle: { detected: true, reasoning: "Coded phrase.", terms: ["term a", "term b"] } }),
			behaviour(),
		);
		expect(decision.verdict).toBe("revise");
		expect(decision.feedback?.items).toEqual([
			{ paragraphs: ["Coded phrase.", "Detected terms: term a, term b"] },
		]);
	});
});

describe("quoted phrases", () => {
	const quoted = (quote: string): string | undefined => {
		const score: CommentScore = {
			...CLEAN_SCORE,
			exceeds_tolerance: true,
			objectionable_phrases: [{ quote, explanation: "A direct insult.", suggestedRewrite: "" }],
		};
		return decide(result({ commentScore: score }), behaviour()).feedback?.items[0]?.quote;
	};

	it("removes quotation marks the API wraps around a phrase, since the page adds its own", () => {
		expect(quoted('"clueless middle manager"')).toBe("clueless middle manager");
		expect(quoted("“clueless middle manager”")).toBe("clueless middle manager");
		expect(quoted("'clueless middle manager'")).toBe("clueless middle manager");
		expect(quoted('  "This is the dumbest take I\'ve read all year."  ')).toBe(
			"This is the dumbest take I've read all year.",
		);
	});

	it("keeps quotation marks and apostrophes inside a phrase", () => {
		expect(quoted('so-called "experts" like you')).toBe('so-called "experts" like you');
		expect(quoted("you're all fools")).toBe("you're all fools");
		expect(quoted('"experts" and "gurus"')).toBe('"experts" and "gurus"');
		expect(quoted("idiots")).toBe("idiots");
	});

	it("drops a quote that is only quotation marks", () => {
		expect(quoted('""')).toBeUndefined();
	});
});
