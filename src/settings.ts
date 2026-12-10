/**
 * Plugin settings: their shape, defaults, and validation.
 *
 * The strictness levels and their floors match the Respectify API and the
 * WordPress plugin: threats, identity attacks, sexual content and harassment
 * can be made stricter than Standard but never looser.
 */

import type { PluginContext } from "emdash/plugin";
import { z } from "zod";

export const TOLERANCE_LEVELS = [
	"off",
	"permissive",
	"relaxed",
	"standard",
	"strict",
	"zero_tolerance",
] as const;

export type ToleranceLevel = (typeof TOLERANCE_LEVELS)[number];

export const FLOORED_LEVELS = ["standard", "strict", "zero_tolerance"] as const;

export const LEVEL_LABELS: Record<ToleranceLevel, string> = {
	off: "Off",
	permissive: "Permissive",
	relaxed: "Relaxed",
	standard: "Standard",
	strict: "Strict",
	zero_tolerance: "Zero tolerance",
};

export const HEALTH_ITEMS = [
	"threat",
	"identity_attack",
	"sexual_content",
	"harassment",
	"insult",
	"profanity",
	"dismissive_tone",
	"logical_fallacy",
	"low_effort",
	"quality",
] as const;

export type HealthItem = (typeof HEALTH_ITEMS)[number];

export const FLOORED_ITEMS: readonly HealthItem[] = [
	"threat",
	"identity_attack",
	"sexual_content",
	"harassment",
];

export const HEALTH_ITEM_LABELS: Record<HealthItem, string> = {
	threat: "Threats of violence or harm",
	identity_attack: "Identity attacks and slurs",
	sexual_content: "Sexual content",
	harassment: "Harassment",
	insult: "Insults",
	profanity: "Profanity",
	dismissive_tone: "Dismissive tone",
	logical_fallacy: "Logical fallacies",
	low_effort: "Low-effort comments",
	quality: "Comment quality",
};

export function isFlooredItem(item: HealthItem): boolean {
	return FLOORED_ITEMS.includes(item);
}

const levelSchema = z.enum(TOLERANCE_LEVELS);
const flooredLevelSchema = z.enum(FLOORED_LEVELS);

export const tolerancesSchema = z.object({
	threat: flooredLevelSchema,
	identity_attack: flooredLevelSchema,
	sexual_content: flooredLevelSchema,
	harassment: flooredLevelSchema,
	insult: levelSchema,
	profanity: levelSchema,
	dismissive_tone: levelSchema,
	logical_fallacy: levelSchema,
	low_effort: levelSchema,
	quality: levelSchema,
});

export type Tolerances = z.infer<typeof tolerancesSchema>;

export const DEFAULT_TOLERANCES: Tolerances = {
	threat: "standard",
	identity_attack: "standard",
	sexual_content: "standard",
	harassment: "standard",
	insult: "standard",
	profanity: "standard",
	dismissive_tone: "standard",
	logical_fallacy: "standard",
	low_effort: "standard",
	quality: "standard",
};

const topicListSchema = z
	.array(z.string().trim().min(1).max(200))
	.max(50)
	.default([]);

export const behaviourSchema = z.object({
	checkHealth: z.boolean().default(true),
	checkSpam: z.boolean().default(true),
	checkRelevance: z.boolean().default(true),
	checkDogwhistles: z.boolean().default(true),
	/** What to do with an off-topic comment. Banned topics always ask for a revision. */
	offTopic: z.enum(["allow", "revise"]).default("allow"),
	/**
	 * What the server does with a comment that fails and reached it without
	 * going through the coaching step.
	 */
	backstop: z.enum(["hold", "reject"]).default("hold"),
	bannedTopics: topicListSchema,
	sensitiveTopics: topicListSchema,
	tolerances: tolerancesSchema.default(DEFAULT_TOLERANCES),
});

export type Behaviour = z.infer<typeof behaviourSchema>;

export const DEFAULT_BEHAVIOUR: Behaviour = behaviourSchema.parse({});

export const credentialsSchema = z.object({
	email: z.email().max(254),
	apiKey: z.string().min(8).max(512),
});

export type Credentials = z.infer<typeof credentialsSchema>;

/** Setting keys. `apiKey` is declared `secret` in the manifest, so the host encrypts it. */
export const SETTING_EMAIL = "email";
export const SETTING_API_KEY = "apiKey";
export const SETTING_BEHAVIOUR = "behaviour";

/** Splits a textarea value into a clean list, one topic per line. */
export function parseTopicLines(value: unknown): string[] {
	if (typeof value !== "string") return [];
	return value
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

/**
 * Reads the saved behaviour settings. A missing or invalid stored value is
 * replaced by the defaults, so a bad write can never loosen a floored level.
 */
export async function loadBehaviour(ctx: Pick<PluginContext, "settings">): Promise<Behaviour> {
	const stored = await ctx.settings.get<unknown>(SETTING_BEHAVIOUR);
	const parsed = behaviourSchema.safeParse(stored ?? {});
	return parsed.success ? parsed.data : DEFAULT_BEHAVIOUR;
}

/** Reads the saved credentials, or null when the plugin is not set up yet. */
export async function loadCredentials(
	ctx: Pick<PluginContext, "settings">,
): Promise<Credentials | null> {
	const email = await ctx.settings.get<unknown>(SETTING_EMAIL);
	const apiKey = await ctx.settings.get<unknown>(SETTING_API_KEY);
	const parsed = credentialsSchema.safeParse({ email, apiKey });
	return parsed.success ? parsed.data : null;
}

/** True when at least one check that calls the API is switched on. */
export function anyCheckEnabled(behaviour: Behaviour): boolean {
	return (
		behaviour.checkHealth ||
		behaviour.checkSpam ||
		behaviour.checkRelevance ||
		behaviour.checkDogwhistles
	);
}

/** True when a switched-on check needs the article's text as context. */
export function needsArticleContext(behaviour: Behaviour): boolean {
	return behaviour.checkHealth || behaviour.checkRelevance || behaviour.checkDogwhistles;
}
