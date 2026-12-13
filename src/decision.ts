/**
 * Turns a Respectify result into a verdict and the feedback shown to the
 * commenter. The order and wording follow the WordPress plugin.
 */

import type { CommentScore, Finding, MegacallResult } from "./respectify-api.js";
import type { Behaviour } from "./settings.js";

/**
 * - `pass`: nothing wrong; post it.
 * - `revise`: send it back to the commenter with feedback.
 * - `spam`: certain spam; it is stored as spam and never coached.
 * - `hold`: the commenter has used every revision; a moderator decides.
 * - `skipped`: the check could not run; the site's own settings decide.
 */
export type Verdict = "pass" | "revise" | "spam" | "hold" | "skipped";

export interface FeedbackItem {
	/** The commenter's own words that the feedback is about. */
	quote?: string;
	paragraphs: string[];
	suggestion?: string;
}

export interface Feedback {
	summary: string;
	items: FeedbackItem[];
}

export interface Decision {
	verdict: Verdict;
	/** Shown to moderators only. */
	reason: string;
	feedback: Feedback | null;
}

function paragraphs(text: string): string[] {
	return text
		.split(/\n{2,}/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
}

/** A double quotation mark, straight or curly. */
const DOUBLE_QUOTE = /["\u201C\u201D]/;
/** A phrase that both starts and ends with a quotation mark, straight or curly. */
const WRAPPED_IN_QUOTES = /^["'“‘].*["'”’]$/s;

/**
 * Removes the quotation marks the API sometimes wraps around a phrase, since
 * the page adds its own. Marks inside the phrase are kept.
 */
function unquote(text: string): string {
	let phrase = text.trim();
	while (WRAPPED_IN_QUOTES.test(phrase)) {
		const inner = phrase.slice(1, -1);
		// Double marks inside mean the outer ones belong to separate quoted pieces.
		if (DOUBLE_QUOTE.test(inner) && DOUBLE_QUOTE.test(phrase.charAt(0))) break;
		phrase = inner.trim();
	}
	return phrase;
}

function findingItems(findings: Finding[]): FeedbackItem[] {
	return findings.map((finding) => {
		const item: FeedbackItem = { paragraphs: paragraphs(finding.explanation) };
		const quote = finding.quote ? unquote(finding.quote) : "";
		if (quote) item.quote = quote;
		if (finding.suggestedRewrite) item.suggestion = finding.suggestedRewrite;
		return item;
	});
}

function healthFeedback(score: CommentScore): Feedback {
	if (score.objectionable_phrases.length > 0) {
		return {
			summary: "Your comment will be read by others as rude.",
			items: findingItems(score.objectionable_phrases),
		};
	}
	if (score.negative_tone_phrases.length > 0) {
		return {
			summary: "Your comment may discourage others from engaging.",
			items: findingItems(score.negative_tone_phrases),
		};
	}
	if (score.logical_fallacies.length > 0) {
		return {
			summary: "Your comment contains reasoning that may not hold up.",
			items: findingItems(score.logical_fallacies),
		};
	}
	if (score.health_items.low_effort?.is_acceptable === false) {
		return { summary: "Your comment doesn't add much to the discussion.", items: [] };
	}
	if (score.health_items.quality?.is_acceptable === false) {
		return {
			summary:
				"Your comment could add more to the discussion. Explaining your reasoning, or engaging with the article or other comments, would help.",
			items: [],
		};
	}
	return {
		summary: "Your comment may come across as hostile to others.",
		items: score.toxicity_explanation
			? [{ paragraphs: paragraphs(score.toxicity_explanation) }]
			: [],
	};
}

/**
 * Decides what happens to a comment. Only checks the site has switched on
 * are considered, even if the result carries more.
 */
export function decide(result: MegacallResult, behaviour: Behaviour): Decision {
	if (behaviour.checkSpam && result.spam?.is_spam) {
		return { verdict: "spam", reason: "Respectify: spam", feedback: null };
	}

	let spamItem: FeedbackItem | null = null;
	if (behaviour.checkSpam && result.spam?.suspected_spam) {
		spamItem = {
			paragraphs: result.spam.suggestion
				? paragraphs(result.spam.suggestion)
				: ["This looks like spam."],
		};
	}

	let feedback: Feedback | null = null;
	let reason = "";

	if (behaviour.checkHealth && result.commentScore?.exceeds_tolerance) {
		feedback = healthFeedback(result.commentScore);
		reason = "Respectify: comment health";
	} else if (behaviour.checkDogwhistles && result.dogwhistle?.detected) {
		const item: FeedbackItem = { paragraphs: paragraphs(result.dogwhistle.reasoning) };
		if (result.dogwhistle.terms.length > 0) {
			item.paragraphs.push(`Detected terms: ${result.dogwhistle.terms.join(", ")}`);
		}
		feedback = {
			summary: "Your comment contains language that may carry unintended meanings.",
			items: [item],
		};
		reason = "Respectify: possible dogwhistle";
	} else if (
		behaviour.checkRelevance &&
		behaviour.offTopic === "revise" &&
		result.relevance?.on_topic === false
	) {
		feedback = {
			summary: "Your comment doesn't seem to relate to the article.",
			items: [{ paragraphs: paragraphs(result.relevance.on_topic_reasoning) }],
		};
		reason = "Respectify: off topic";
	} else if (
		behaviour.checkRelevance &&
		behaviour.bannedTopics.length > 0 &&
		(result.relevance?.banned_topics.length ?? 0) > 0
	) {
		feedback = {
			summary:
				"Your comment touches on topics that the site owner prefers not to have discussed here.",
			items: [{ paragraphs: paragraphs(result.relevance?.banned_topics_reasoning ?? "") }],
		};
		reason = "Respectify: unwanted topic";
	}

	if (spamItem) {
		feedback = feedback
			? { summary: feedback.summary, items: [spamItem, ...feedback.items] }
			: { summary: "This looks like spam.", items: [spamItem] };
		reason = reason || "Respectify: suspected spam";
	}

	if (feedback) return { verdict: "revise", reason, feedback };
	return { verdict: "pass", reason: "Respectify: passed", feedback: null };
}
