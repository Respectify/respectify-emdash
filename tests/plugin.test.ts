/**
 * Runs the built plugin through EmDash's sandbox, comment pipeline and admin
 * boundary. Respectify itself is replaced by queued HTTP responses.
 */

import {
	createPluginRuntimeTestHost,
	type PluginRuntimeTestHost,
} from "@emdash-cms/plugin-test";
import { afterEach, describe, expect, it, vi } from "vitest";

const API = "https://app.respectify.ai/v0.2";
const EMAIL = "owner@example.com";
const API_KEY = "test-key-0123456789";
const TOKEN = "revisiontoken0123456789";
const ENCRYPTION_KEY = "emdash_enc_v1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const RUDE_BODY = "The people against this are idiots who have never seen a bear.";
const KIND_BODY = "The people against this may not have seen the damage a bear does.";

const CLEAN_SCORE = {
	logical_fallacies: [],
	objectionable_phrases: [],
	negative_tone_phrases: [],
	toxicity_explanation: "",
	exceeds_tolerance: false,
	health_items: {},
};

const RUDE_RESULT = {
	comment_score: {
		...CLEAN_SCORE,
		exceeds_tolerance: true,
		objectionable_phrases: [
			{
				quoted_objectionable_phrase: "idiots",
				explanation: "This is a direct insult.",
				suggested_rewrite: "people who disagree",
			},
		],
	},
	spam_check: { is_spam: false, suspected_spam: false, reasoning: "", confidence: 0.9 },
	relevance_check: null,
	dogwhistle_check: null,
};

const CLEAN_RESULT = { ...RUDE_RESULT, comment_score: CLEAN_SCORE };

const SPAM_RESULT = {
	...CLEAN_RESULT,
	spam_check: { is_spam: true, suspected_spam: false, reasoning: "Link farm", confidence: 0.99 },
};

let host: PluginRuntimeTestHost | undefined;

afterEach(async () => {
	vi.unstubAllEnvs();
	await host?.dispose();
	host = undefined;
});

function json(body: unknown, init: ResponseInit = {}): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		...init,
		headers: { "content-type": "application/json", ...init.headers },
	});
}

interface SetupOptions {
	configured?: boolean;
	moderation?: "all" | "first_time" | "none";
	behaviour?: Record<string, unknown>;
}

async function setup(options: SetupOptions = {}): Promise<PluginRuntimeTestHost> {
	const created = await createPluginRuntimeTestHost();
	host = created;
	await created.fixtures.collection({
		slug: "posts",
		label: "Posts",
		commentsEnabled: true,
		commentsModeration: options.moderation ?? "none",
		fields: [{ slug: "title", label: "Title", type: "string" }],
	});
	await created.fixtures.content("posts", {
		id: "bins",
		status: "published",
		publishedAt: new Date().toISOString(),
		data: { title: "Should the town build bear-proof bins?" },
	});
	if (options.configured !== false) {
		await created.fixtures.plugin.setting("email", EMAIL);
		await created.fixtures.plugin.setting("apiKey", API_KEY);
	}
	if (options.behaviour) await created.fixtures.plugin.setting("behaviour", options.behaviour);
	return created;
}

async function queueTopic(h: PluginRuntimeTestHost): Promise<void> {
	await h.http.respond(`${API}/inittopic`, json({ article_id: "article-1" }));
}

async function queueMegacall(h: PluginRuntimeTestHost, body: unknown, init?: ResponseInit): Promise<void> {
	await h.http.respond(`${API}/megacall`, json(body, init));
}

interface CheckData {
	action: "submit" | "revise";
	feedback?: { summary: string; items: Array<{ quote?: string; paragraphs: string[] }> };
	revisionToken?: string;
}

async function check(
	h: PluginRuntimeTestHost,
	body: string,
	extra: { revisionToken?: string; ip?: string | null } = {},
): Promise<CheckData> {
	// Straight into the sandbox, so the test can say which visitor is calling.
	const data = await h.transport.invokeRoute(
		"check",
		{ collection: "posts", contentId: "bins", body, revisionToken: extra.revisionToken },
		{
			method: "POST",
			meta: {
				ip: extra.ip === undefined ? "203.0.113.7" : extra.ip,
				userAgent: "test",
				referer: null,
				geo: null,
			},
		},
	);
	return data as CheckData;
}

async function submit(h: PluginRuntimeTestHost, body: string): Promise<{ status: number; state?: string }> {
	const response = await h.actions.comments.submit({
		collection: "posts",
		contentId: "bins",
		authorName: "Sam",
		authorEmail: "sam@example.com",
		body,
	});
	if (response.status !== 201) return { status: response.status };
	const parsed = (await response.json()) as { data: { status: string } };
	return { status: 201, state: parsed.data.status };
}

function megacalls(h: PluginRuntimeTestHost): Array<{ headers: Record<string, string>; body: string }> {
	return h.http
		.requests()
		.filter((request) => request.url === `${API}/megacall`)
		.map((request) => ({
			headers: request.headers,
			body: new TextDecoder().decode(request.body),
		}));
}

describe("coaching flow", () => {
	it("sends a rude comment back with feedback, then lets the revision post without a second check", async () => {
		const h = await setup();
		await queueTopic(h);
		await queueMegacall(h, RUDE_RESULT, { headers: { "X-Respectify-Revision-Token": TOKEN } });

		const first = await check(h, RUDE_BODY);
		expect(first.action).toBe("revise");
		expect(first.revisionToken).toBe(TOKEN);
		expect(first.feedback).toEqual({
			summary: "Your comment will be read by others as rude.",
			items: [
				{ quote: "idiots", paragraphs: ["This is a direct insult."], suggestion: "people who disagree" },
			],
		});

		await queueMegacall(h, CLEAN_RESULT);
		const second = await check(h, KIND_BODY, { revisionToken: TOKEN });
		expect(second).toEqual({ action: "submit" });

		const calls = megacalls(h);
		expect(calls).toHaveLength(2);
		// A revision carries the token, so the free plan counts it as the same comment.
		expect(calls[1]?.headers["x-respectify-revision-token"]).toBe(TOKEN);

		const posted = await submit(h, KIND_BODY);
		expect(posted).toEqual({ status: 201, state: "approved" });
		// The server reused the commenter's own check instead of asking Respectify again.
		expect(megacalls(h)).toHaveLength(2);
	});

	it("never sends the commenter's name, email or IP address to Respectify", async () => {
		const h = await setup();
		await queueTopic(h);
		await queueMegacall(h, RUDE_RESULT);
		await check(h, RUDE_BODY);
		await queueMegacall(h, CLEAN_RESULT);
		await submit(h, KIND_BODY);

		const sent = h.http
			.requests()
			.map((request) => `${JSON.stringify(request.headers)} ${new TextDecoder().decode(request.body)}`)
			.join("\n");
		expect(sent).not.toContain("sam@example.com");
		expect(sent).not.toContain("Sam");
		expect(sent).not.toContain("203.0.113.7");
		expect(sent).toContain(EMAIL);
	});

	it("gives the entry's text to Respectify once and reuses the article id", async () => {
		const h = await setup();
		await queueTopic(h);
		await queueMegacall(h, CLEAN_RESULT);
		await queueMegacall(h, CLEAN_RESULT);
		await check(h, "First comment about the bins.");
		await check(h, "Second comment about the bins.");

		const topics = h.http.requests().filter((request) => request.url === `${API}/inittopic`);
		expect(topics).toHaveLength(1);
		expect(new TextDecoder().decode(topics[0]?.body)).toContain("bear-proof bins");
		expect(JSON.parse(megacalls(h)[1]?.body ?? "{}")).toMatchObject({
			article_context_id: "article-1",
		});
	});

	it("asks only for the checks that are switched on", async () => {
		const h = await setup({
			behaviour: { checkSpam: false, checkRelevance: false, checkDogwhistles: false },
		});
		await queueTopic(h);
		await queueMegacall(h, CLEAN_RESULT);
		await check(h, KIND_BODY);
		expect(JSON.parse(megacalls(h)[0]?.body ?? "{}")).toMatchObject({
			run_comment_score: true,
			run_spam_check: false,
			run_relevance_check: false,
			run_dogwhistle_check: false,
		});
	});

	it("does nothing until the plugin is set up", async () => {
		const h = await setup({ configured: false });
		expect(await check(h, RUDE_BODY)).toEqual({ action: "submit" });
		expect(await submit(h, RUDE_BODY)).toEqual({ status: 201, state: "approved" });
		expect(h.http.requests()).toHaveLength(0);
	});

	it("is reachable by a signed-out visitor over HTTP", async () => {
		const h = await setup();
		await queueTopic(h);
		await queueMegacall(h, RUDE_RESULT);
		const response = await h.actions.routes.request("check", {
			method: "POST",
			body: { collection: "posts", contentId: "bins", body: RUDE_BODY },
		});
		expect(response.status).toBe(200);
		const parsed = (await response.json()) as { data: CheckData };
		expect(parsed.data.action).toBe("revise");
	});

	it("ignores a malformed request", async () => {
		const h = await setup();
		const response = await h.actions.routes.request("check", {
			method: "POST",
			body: { collection: "posts; drop", contentId: "bins", body: "x" },
		});
		const parsed = (await response.json()) as { data: CheckData };
		expect(parsed.data).toEqual({ action: "submit" });
		expect(h.http.requests()).toHaveLength(0);
	});
});

describe("server-side backstop", () => {
	it("holds a failing comment that skipped the check", async () => {
		const h = await setup();
		await queueTopic(h);
		await queueMegacall(h, RUDE_RESULT);
		expect(await submit(h, RUDE_BODY)).toEqual({ status: 201, state: "pending" });
	});

	it("holds a comment the commenter was told to revise but posted anyway, without a second check", async () => {
		const h = await setup();
		await queueTopic(h);
		await queueMegacall(h, RUDE_RESULT);
		await check(h, RUDE_BODY);
		expect(await submit(h, RUDE_BODY)).toEqual({ status: 201, state: "pending" });
		expect(megacalls(h)).toHaveLength(1);
	});

	it("rejects it instead when the site chose Reject", async () => {
		const h = await setup({ behaviour: { backstop: "reject" } });
		await queueTopic(h);
		await queueMegacall(h, RUDE_RESULT);
		expect(await submit(h, RUDE_BODY)).toEqual({ status: 403 });
		await expect(h.inspect.comments()).resolves.toHaveLength(0);
	});

	it("stores certain spam as spam", async () => {
		const h = await setup();
		await queueTopic(h);
		await queueMegacall(h, SPAM_RESULT);
		expect(await check(h, "Buy cheap watches at example dot com")).toEqual({ action: "submit" });
		expect(await submit(h, "Buy cheap watches at example dot com")).toEqual({
			status: 201,
			state: "spam",
		});
	});

	it("applies the site's own moderation setting to a comment that passed", async () => {
		const h = await setup({ moderation: "all" });
		await queueTopic(h);
		await queueMegacall(h, CLEAN_RESULT);
		expect(await submit(h, KIND_BODY)).toEqual({ status: 201, state: "pending" });
	});
});

describe("failing open", () => {
	it("lets comments through under the site's settings when Respectify is down, and tells the admin", async () => {
		const h = await setup();
		await queueTopic(h);
		await queueMegacall(h, { error: "boom" }, { status: 503 });

		expect(await check(h, RUDE_BODY)).toEqual({ action: "submit" });
		expect(await submit(h, RUDE_BODY)).toEqual({ status: 201, state: "approved" });
		await expect(h.inspect.kv.get("state:notice")).resolves.toMatchObject({ kind: "server" });

		const widget = await h.admin.loadWidget("status");
		expect(JSON.stringify(widget.blocks)).toContain("Respectify returned an error");
	});

	it("stops calling the API once the free comments are used up, and offers Add credit", async () => {
		const h = await setup();
		await queueTopic(h);
		await queueMegacall(
			h,
			{ error_code: "free_allowance_exhausted", upgrade_url: "https://respectify.ai/dashboard/billing" },
			{ status: 402 },
		);

		expect(await check(h, RUDE_BODY)).toEqual({ action: "submit" });
		expect(await check(h, "Another rude comment, you idiots.")).toEqual({ action: "submit" });
		expect(megacalls(h)).toHaveLength(1);

		const page = JSON.stringify((await h.admin.loadPage("/settings")).blocks);
		expect(page).toContain("Your free Respectify comments are used up");
		expect(page).toContain("https://respectify.ai/dashboard/billing");
	});

	it("clears the notice when a later check succeeds", async () => {
		const h = await setup();
		await queueTopic(h);
		await queueMegacall(h, { error: "boom" }, { status: 500 });
		await check(h, RUDE_BODY);
		await queueMegacall(h, CLEAN_RESULT);
		await check(h, KIND_BODY);
		await expect(h.inspect.kv.get("state:notice")).resolves.toBeNull();
	});
});

describe("rate limiting", () => {
	it("stops checking for one visitor after ten checks, without affecting another visitor", async () => {
		const h = await setup();
		await queueTopic(h);
		for (let index = 0; index < 11; index++) await queueMegacall(h, CLEAN_RESULT);

		for (let index = 0; index < 12; index++) {
			expect(await check(h, `Comment number ${index} about the bins.`)).toEqual({ action: "submit" });
		}
		expect(megacalls(h)).toHaveLength(10);

		await check(h, "A comment from someone else.", { ip: "198.51.100.9" });
		expect(megacalls(h)).toHaveLength(11);
	});

	it("shares one larger allowance between visitors the host cannot tell apart", async () => {
		const h = await setup();
		await queueTopic(h);
		for (let index = 0; index < 30; index++) await queueMegacall(h, CLEAN_RESULT);
		for (let index = 0; index < 32; index++) {
			await check(h, `Comment number ${index} about the bins.`, { ip: null });
		}
		expect(megacalls(h)).toHaveLength(30);
	});

	it("does not store the visitor's IP address", async () => {
		const h = await setup();
		await queueTopic(h);
		await queueMegacall(h, CLEAN_RESULT);
		await check(h, KIND_BODY);
		const stored = JSON.stringify([
			await h.inspect.storage.list("rate_limits"),
			await h.inspect.storage.list("verdicts"),
			await h.inspect.kv.list(),
		]);
		expect(stored).not.toContain("203.0.113.7");
	});
});

describe("admin", () => {
	it("encrypts the API key and never sends it back to the browser", async () => {
		vi.stubEnv("EMDASH_ENCRYPTION_KEY", ENCRYPTION_KEY);
		const h = await setup({ configured: false });

		const saved = await h.admin.submit("/settings", "save_credentials", {
			email: EMAIL,
			apiKey: API_KEY,
		});
		expect(saved.toast).toMatchObject({ type: "success" });
		expect(JSON.stringify(saved)).not.toContain(API_KEY);

		const raw = await h.inspect.settings.raw("apiKey");
		expect(JSON.stringify(raw)).not.toContain(API_KEY);
		expect(raw).toMatchObject({ v: 1 });

		const page = await h.admin.loadPage("/settings");
		expect(JSON.stringify(page)).not.toContain(API_KEY);
		expect(JSON.stringify(page)).toContain('"has_value":true');

		// The saved key still works for a check.
		await queueTopic(h);
		await queueMegacall(h, CLEAN_RESULT);
		await check(h, KIND_BODY);
		expect(megacalls(h)[0]?.headers["x-api-key"]).toBe(API_KEY);
	});

	it("explains what is missing when the site has no encryption key, and saves nothing", async () => {
		const h = await setup({ configured: false });
		const saved = await h.admin.submit("/settings", "save_credentials", {
			email: EMAIL,
			apiKey: API_KEY,
		});
		expect(saved.toast?.type).toBe("error");
		expect(saved.toast?.message).toContain("EMDASH_ENCRYPTION_KEY");
		await expect(h.inspect.setting("email")).resolves.toBeNull();
		await expect(h.inspect.settings.raw("apiKey")).resolves.toBeNull();
	});

	it("keeps the saved key when the key field is left blank", async () => {
		const h = await setup();
		const saved = await h.admin.submit("/settings", "save_credentials", {
			email: "new-owner@example.com",
			apiKey: "",
		});
		expect(saved.toast).toMatchObject({ type: "success" });
		await expect(h.inspect.setting("email")).resolves.toBe("new-owner@example.com");
		await expect(h.inspect.setting("apiKey")).resolves.toBe(API_KEY);
	});

	it("refuses credentials that are not an email and a key", async () => {
		const h = await setup({ configured: false });
		const saved = await h.admin.submit("/settings", "save_credentials", { email: "nope", apiKey: "" });
		expect(saved.toast).toMatchObject({ type: "error" });
		await expect(h.inspect.setting("email")).resolves.toBeNull();
	});

	it("tests the credentials and shows free-plan usage", async () => {
		const h = await setup();
		await h.http.respond(
			`${API}/usercheck`,
			json({ active: true, status: "free_plan", plan_name: "Free plan: 37 of 200 comments used" }),
		);
		const tested = await h.admin.act("/settings", "test_credentials");
		expect(tested.toast).toEqual({ type: "success", message: "Your credentials work." });
		expect(tested.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "meter", value: 37, max: 200 }),
			]),
		);
	});

	it("reports rejected credentials", async () => {
		const h = await setup();
		await h.http.respond(`${API}/usercheck`, json({ error: "Unauthorized" }, { status: 401 }));
		const tested = await h.admin.act("/settings", "test_credentials");
		expect(tested.toast).toMatchObject({ type: "error" });
	});

	it("saves strictness levels but never a floored category below Standard", async () => {
		const h = await setup();
		const values = {
			checkHealth: true,
			checkSpam: false,
			checkRelevance: true,
			checkDogwhistles: true,
			offTopic: "revise",
			backstop: "hold",
			bannedTopics: "crypto\nUS politics after 1970",
			sensitiveTopics: "",
			tolerance_threat: "strict",
			tolerance_identity_attack: "standard",
			tolerance_sexual_content: "standard",
			tolerance_harassment: "zero_tolerance",
			tolerance_insult: "relaxed",
			tolerance_profanity: "off",
			tolerance_dismissive_tone: "standard",
			tolerance_logical_fallacy: "permissive",
			tolerance_low_effort: "standard",
			tolerance_quality: "standard",
		};
		const saved = await h.admin.submit("/settings", "save_behaviour", values);
		expect(saved.toast).toEqual({ type: "success", message: "Settings saved." });
		await expect(h.inspect.setting("behaviour")).resolves.toMatchObject({
			checkSpam: false,
			offTopic: "revise",
			bannedTopics: ["crypto", "US politics after 1970"],
			tolerances: { threat: "strict", profanity: "off", harassment: "zero_tolerance" },
		});

		const loosened = await h.admin.submit("/settings", "save_behaviour", {
			...values,
			tolerance_threat: "relaxed",
		});
		expect(loosened.toast).toMatchObject({ type: "error" });
		await expect(h.inspect.setting("behaviour")).resolves.toMatchObject({
			tolerances: { threat: "strict" },
		});
	});

	it("keeps the admin route private", async () => {
		const h = await setup();
		const response = await h.actions.routes.request("admin", {
			method: "POST",
			body: { type: "page_load", page: "/settings" },
		});
		expect([401, 403]).toContain(response.status);
	});
});

describe("article context", () => {
	it("makes a new article id after the Respectify account changes", async () => {
		vi.stubEnv("EMDASH_ENCRYPTION_KEY", ENCRYPTION_KEY);
		const h = await setup();
		await queueTopic(h);
		await queueMegacall(h, CLEAN_RESULT);
		await check(h, "First comment about the bins.");

		await h.admin.submit("/settings", "save_credentials", {
			email: "other-owner@example.com",
			apiKey: "another-key-0123456789",
		});
		await h.http.respond(`${API}/inittopic`, json({ article_id: "article-2" }));
		await queueMegacall(h, CLEAN_RESULT);
		await check(h, "Second comment about the bins.");

		expect(JSON.parse(megacalls(h)[1]?.body ?? "{}")).toMatchObject({
			article_context_id: "article-2",
		});
	});
});
