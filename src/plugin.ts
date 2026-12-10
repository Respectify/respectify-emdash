/**
 * Respectify for EmDash.
 *
 * - `check` (public route): the comment form asks whether a comment is ready
 *   to post, and gets feedback for the commenter when it is not.
 * - `comment:beforeCreate`: the server-side backstop. It reuses the verdict
 *   the check stored, or evaluates the comment itself.
 * - `comment:moderate`: holds a failing comment that skipped the check, and
 *   otherwise applies the site's own comment settings.
 *
 * The commenter's name, email address and IP address are never sent to
 * Respectify. Only the comment's text and the entry's text are.
 */

import type { ModerationDecision, StorageCollection } from "emdash";
import type { PluginContext, SandboxedPlugin } from "emdash/plugin";
import { z } from "zod";

import {
	ACTION_SAVE_BEHAVIOUR,
	ACTION_SAVE_CREDENTIALS,
	ACTION_TEST,
	settingsPage,
	statusWidget,
	type AccountView,
	type BlockResponse,
	type Toast,
} from "./admin.js";
import { ArticleContext } from "./article-context.js";
import type { Decision, Feedback, Verdict } from "./decision.js";
import { evaluateComment, type EvaluateDeps } from "./evaluate.js";
import {
	RespectifyApi,
	RespectifyApiError,
	isValidRevisionToken,
	type FetchLike,
} from "./respectify-api.js";
import {
	HEALTH_ITEMS,
	SETTING_API_KEY,
	SETTING_BEHAVIOUR,
	SETTING_EMAIL,
	behaviourSchema,
	credentialsSchema,
	loadBehaviour,
	loadCredentials,
	parseTopicLines,
	type Behaviour,
} from "./settings.js";
import {
	ArticleCache,
	CounterStore,
	NoticeStore,
	RateLimiter,
	VerdictStore,
	commentKey,
	getSalt,
	sha256Hex,
	type RateBucket,
	type VerdictRecord,
} from "./stores.js";

const RATE_WINDOW_MS = 5 * 60_000;
/** Checks one visitor may run in a window. Each revision is one check. */
const VISITOR_LIMIT = 10;
/** Used when the host cannot tell visitors apart; all of them share this. */
const UNKNOWN_VISITOR_LIMIT = 30;
/** Checks on one entry in a window, whoever makes them. */
const ENTRY_LIMIT = 60;

const CLEANUP_TASK = "cleanup";
const KV_ACCOUNT = "state:account";
const METADATA_KEY = "respectify";

const checkInputSchema = z.object({
	collection: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
	contentId: z.string().min(1).max(64),
	parentId: z.string().min(1).max(64).nullish(),
	body: z.string().trim().min(1).max(5000),
	revisionToken: z.string().max(128).nullish(),
});

const requestMetaSchema = z.object({ ip: z.string().nullable() }).partial();

const interactionSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("page_load"), page: z.string() }),
	z.object({ type: z.literal("block_action"), action_id: z.string(), page: z.string().optional() }),
	z.object({
		type: z.literal("form_submit"),
		action_id: z.string(),
		values: z.record(z.string(), z.unknown()),
		page: z.string().optional(),
	}),
]);

const storedVerdictSchema = z.object({
	verdict: z.enum(["pass", "revise", "spam", "hold", "skipped"]),
	reason: z.string(),
});

export interface CheckResponse {
	action: "submit" | "revise";
	feedback?: Feedback;
	revisionToken?: string;
}

const SUBMIT: CheckResponse = { action: "submit" };

function verdictStore(ctx: PluginContext): VerdictStore {
	return new VerdictStore(ctx.storage.verdicts as StorageCollection<VerdictRecord>);
}

function rateLimiter(ctx: PluginContext): RateLimiter {
	return new RateLimiter(ctx.storage.rate_limits as StorageCollection<RateBucket>);
}

interface Runtime {
	behaviour: Behaviour;
	deps: EvaluateDeps;
}

/** Everything an evaluation needs, or null when the plugin is not set up. */
async function buildRuntime(ctx: PluginContext, now: number): Promise<Runtime | null> {
	const http = ctx.http;
	if (!http) return null;
	const credentials = await loadCredentials(ctx);
	if (!credentials) return null;
	const behaviour = await loadBehaviour(ctx);
	const fetchFn: FetchLike = (url, init) => http.fetch(url, init);
	const api = new RespectifyApi(fetchFn, credentials.email, credentials.apiKey);
	return {
		behaviour,
		deps: {
			api,
			behaviour,
			verdicts: verdictStore(ctx),
			notices: new NoticeStore(ctx.kv),
			counters: new CounterStore(ctx.kv),
			articles: new ArticleContext(
				ctx.content,
				api,
				new ArticleCache(ctx.kv),
				credentials.email.toLowerCase(),
			),
			log: ctx.log,
			now,
		},
	};
}

function toCheckResponse(decision: Decision, revisionToken: string | null): CheckResponse {
	if (decision.verdict !== "revise" || !decision.feedback) return SUBMIT;
	const response: CheckResponse = { action: "revise", feedback: decision.feedback };
	if (revisionToken) response.revisionToken = revisionToken;
	return response;
}

/** The site's own rules, the same ones EmDash's built-in moderator applies. */
function siteDecision(
	event: Parameters<NonNullable<ModerateHandler>>[0],
	note: string,
): ModerationDecision {
	const { comment, collectionSettings, priorApprovedCount } = event;
	if (collectionSettings.commentsAutoApproveUsers && comment.authorUserId) {
		return { status: "approved", reason: `Authenticated CMS user${note}` };
	}
	if (collectionSettings.commentsModeration === "none") {
		return { status: "approved", reason: `Moderation disabled${note}` };
	}
	if (collectionSettings.commentsModeration === "first_time" && priorApprovedCount > 0) {
		return { status: "approved", reason: `Returning commenter${note}` };
	}
	return { status: "pending", reason: `Held for review${note}` };
}

type ModerateHandler = Extract<
	NonNullable<NonNullable<SandboxedPlugin["hooks"]>["comment:moderate"]>,
	(...args: never[]) => unknown
>;

// ── Admin ────────────────────────────────────────────────────────────────────

async function renderSettings(ctx: PluginContext, toast?: Toast): Promise<BlockResponse> {
	const email = (await ctx.settings.get<unknown>(SETTING_EMAIL)) ?? "";
	const credentials = await loadCredentials(ctx);
	const response: BlockResponse = {
		blocks: settingsPage({
			email: typeof email === "string" ? email : "",
			hasApiKey: credentials !== null,
			behaviour: await loadBehaviour(ctx),
			account: await ctx.kv.get<AccountView>(KV_ACCOUNT),
			notice: await new NoticeStore(ctx.kv).get(),
		}),
	};
	if (toast) response.toast = toast;
	return response;
}

async function saveCredentials(
	ctx: PluginContext,
	values: Record<string, unknown>,
): Promise<BlockResponse> {
	const submittedKey = typeof values.apiKey === "string" ? values.apiKey.trim() : "";
	const existing = await loadCredentials(ctx);
	// A blank key field means "keep the saved key".
	const parsed = credentialsSchema.safeParse({
		email: typeof values.email === "string" ? values.email.trim() : "",
		apiKey: submittedKey || existing?.apiKey,
	});
	if (!parsed.success) {
		return renderSettings(ctx, {
			type: "error",
			message: "Enter the email on your Respectify account and an API key.",
		});
	}
	if (submittedKey) {
		// The key is saved first, so a refusal leaves the old credentials whole.
		try {
			await ctx.settings.set(SETTING_API_KEY, parsed.data.apiKey);
		} catch (error) {
			ctx.log.error("Could not save the Respectify API key", {
				error: error instanceof Error ? error.name : "unknown",
			});
			return renderSettings(ctx, {
				type: "error",
				message:
					"The API key could not be saved. EmDash encrypts it, so the site needs EMDASH_ENCRYPTION_KEY set on the server.",
			});
		}
	}
	await ctx.settings.set(SETTING_EMAIL, parsed.data.email);

	// The account panel and any notice belong to the old account.
	await ctx.kv.delete(KV_ACCOUNT);
	await new NoticeStore(ctx.kv).clear();
	return renderSettings(ctx, { type: "success", message: "Credentials saved. Select Test to check them." });
}

async function saveBehaviour(
	ctx: PluginContext,
	values: Record<string, unknown>,
): Promise<BlockResponse> {
	const tolerances: Record<string, unknown> = {};
	for (const item of HEALTH_ITEMS) tolerances[item] = values[`tolerance_${item}`];
	const parsed = behaviourSchema.safeParse({
		checkHealth: values.checkHealth,
		checkSpam: values.checkSpam,
		checkRelevance: values.checkRelevance,
		checkDogwhistles: values.checkDogwhistles,
		offTopic: values.offTopic,
		backstop: values.backstop,
		bannedTopics: parseTopicLines(values.bannedTopics),
		sensitiveTopics: parseTopicLines(values.sensitiveTopics),
		tolerances,
	});
	if (!parsed.success) {
		// Includes an attempt to set a floored category below Standard.
		return renderSettings(ctx, {
			type: "error",
			message: "Those settings are not valid, so nothing was saved.",
		});
	}
	await ctx.settings.set(SETTING_BEHAVIOUR, parsed.data);
	return renderSettings(ctx, { type: "success", message: "Settings saved." });
}

async function testCredentials(ctx: PluginContext): Promise<BlockResponse> {
	const http = ctx.http;
	const credentials = await loadCredentials(ctx);
	if (!http || !credentials) {
		return renderSettings(ctx, { type: "error", message: "Save your email and API key first." });
	}
	const api = new RespectifyApi(
		(url, init) => http.fetch(url, init),
		credentials.email,
		credentials.apiKey,
	);
	const notices = new NoticeStore(ctx.kv);
	try {
		const status = await api.checkAccount();
		const view: AccountView = { status, checkedAt: new Date().toISOString() };
		await ctx.kv.set(KV_ACCOUNT, view);
		if (status.active) {
			await notices.clear();
			return renderSettings(ctx, { type: "success", message: "Your credentials work." });
		}
		return renderSettings(ctx, {
			type: "error",
			message: "The credentials are valid, but the account is not active.",
		});
	} catch (error) {
		const kind = error instanceof RespectifyApiError ? error.kind : "server";
		if (kind === "auth") {
			await ctx.kv.delete(KV_ACCOUNT);
			return renderSettings(ctx, {
				type: "error",
				message: "Respectify did not accept that email and API key.",
			});
		}
		return renderSettings(ctx, {
			type: "error",
			message: "Respectify could not be reached. Try again in a minute.",
		});
	}
}

async function renderWidget(ctx: PluginContext): Promise<BlockResponse> {
	return {
		blocks: statusWidget({
			configured: (await loadCredentials(ctx)) !== null,
			notice: await new NoticeStore(ctx.kv).get(),
			counters: await new CounterStore(ctx.kv).today(Date.now()),
		}),
	};
}

// ── Plugin ───────────────────────────────────────────────────────────────────

const plugin: SandboxedPlugin = {
	hooks: {
		"plugin:install": async (_event, ctx) => {
			await getSalt(ctx.kv);
		},

		"plugin:activate": async (_event, ctx) => {
			await ctx.cron?.schedule(CLEANUP_TASK, { schedule: "17 * * * *" });
		},

		cron: async (event, ctx) => {
			if (event.name !== CLEANUP_TASK) return;
			const now = Date.now();
			await verdictStore(ctx).deleteExpired(now);
			await rateLimiter(ctx).deleteExpired(now);
		},

		"comment:beforeCreate": {
			priority: 20,
			// A Respectify check can take several seconds; the default is five.
			timeout: 28_000,
			errorPolicy: "continue",
			handler: async (event, ctx) => {
				const now = Date.now();
				const runtime = await buildRuntime(ctx, now);
				if (!runtime) return;

				const { comment } = event;
				const key = await commentKey(
					comment.collection,
					comment.contentId,
					comment.parentId,
					comment.body,
				);
				// Use the verdict from the commenter's own check when there is one,
				// so a comment is never evaluated (or billed) twice.
				let decision = await runtime.deps.verdicts.take(key, now);
				if (!decision) {
					const evaluation = await evaluateComment(
						{
							collection: comment.collection,
							contentId: comment.contentId,
							parentId: comment.parentId,
							body: comment.body,
							revisionToken: null,
						},
						runtime.deps,
					);
					decision = evaluation.decision;
					await runtime.deps.verdicts.take(key, now);
				}

				if (decision.verdict === "revise" && runtime.behaviour.backstop === "reject") {
					return false;
				}
				return {
					...event,
					metadata: {
						...event.metadata,
						[METADATA_KEY]: { verdict: decision.verdict, reason: decision.reason },
					},
				};
			},
		},

		"comment:moderate": {
			exclusive: true,
			handler: async (event) => {
				const stored = storedVerdictSchema.safeParse(event.metadata[METADATA_KEY]);
				const verdict: Verdict | null = stored.success ? stored.data.verdict : null;
				const reason = stored.success ? stored.data.reason : "";

				if (verdict === "spam") return { status: "spam", reason };
				if (verdict === "revise" || verdict === "hold") return { status: "pending", reason };
				if (verdict === "pass") return siteDecision(event, " (Respectify: passed)");
				return siteDecision(event, " (Respectify: not checked)");
			},
		},
	},

	routes: {
		check: {
			public: true,
			methods: ["POST"],
			handler: async (routeCtx, ctx): Promise<CheckResponse> => {
				const parsed = checkInputSchema.safeParse(routeCtx.input);
				if (!parsed.success) return SUBMIT;
				const input = parsed.data;

				const now = Date.now();
				const runtime = await buildRuntime(ctx, now);
				if (!runtime) return SUBMIT;

				const meta = requestMetaSchema.safeParse(routeCtx.requestMeta);
				const ip = meta.success ? (meta.data.ip ?? null) : null;
				const visitor = ip ? await sha256Hex([await getSalt(ctx.kv), ip]) : "unknown";
				const allowed = await rateLimiter(ctx).allow(
					[
						{
							scope: "visitor",
							key: visitor,
							limit: ip ? VISITOR_LIMIT : UNKNOWN_VISITOR_LIMIT,
							windowMs: RATE_WINDOW_MS,
						},
						{
							scope: "entry",
							key: await sha256Hex([input.collection, input.contentId]),
							limit: ENTRY_LIMIT,
							windowMs: RATE_WINDOW_MS,
						},
					],
					now,
				);
				// Over the limit: no check here. EmDash's own limit on comment
				// submissions still applies, and the server-side check still runs.
				if (!allowed) return SUBMIT;

				const evaluation = await evaluateComment(
					{
						collection: input.collection,
						contentId: input.contentId,
						parentId: input.parentId ?? null,
						body: input.body,
						revisionToken: isValidRevisionToken(input.revisionToken) ? input.revisionToken : null,
					},
					runtime.deps,
				);
				return toCheckResponse(evaluation.decision, evaluation.revisionToken);
			},
		},

		admin: {
			permission: "plugins:manage",
			handler: async (routeCtx, ctx): Promise<BlockResponse> => {
				const parsed = interactionSchema.safeParse(routeCtx.input);
				if (!parsed.success) return { blocks: [] };
				const interaction = parsed.data;

				if (interaction.page?.startsWith("widget:")) return renderWidget(ctx);

				if (interaction.type === "form_submit") {
					if (interaction.action_id === ACTION_SAVE_CREDENTIALS) {
						return saveCredentials(ctx, interaction.values);
					}
					if (interaction.action_id === ACTION_SAVE_BEHAVIOUR) {
						return saveBehaviour(ctx, interaction.values);
					}
				}
				if (interaction.type === "block_action" && interaction.action_id === ACTION_TEST) {
					return testCredentials(ctx);
				}
				return renderSettings(ctx);
			},
		},
	},
};

export default plugin;
