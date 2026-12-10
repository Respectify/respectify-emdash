/**
 * The admin settings page and dashboard widget, as declarative blocks.
 * These functions only build the page from state; `plugin.ts` loads and saves.
 *
 * The saved API key is never part of the page: the key field only says
 * whether a key is saved.
 */

import { RESPECTIFY_BILLING_URL, type AccountStatus, type ApiErrorKind } from "./respectify-api.js";
import {
	FLOORED_LEVELS,
	HEALTH_ITEMS,
	HEALTH_ITEM_LABELS,
	LEVEL_LABELS,
	TOLERANCE_LEVELS,
	isFlooredItem,
	type Behaviour,
} from "./settings.js";
import type { DailyCounters, Notice } from "./stores.js";

interface Option {
	label: string;
	value: string;
}

type FormField =
	| { type: "text_input"; action_id: string; label: string; initial_value?: string; multiline?: boolean; placeholder?: string }
	| { type: "secret_input"; action_id: string; label: string; has_value?: boolean; placeholder?: string }
	| { type: "toggle"; action_id: string; label: string; description?: string; initial_value?: boolean }
	| { type: "select"; action_id: string; label: string; options: Option[]; initial_value?: string };

type ActionElement =
	| { type: "button"; action_id: string; label: string; style?: "primary" | "secondary" }
	| { type: "link"; label: string; target: { kind: "external"; url: string } | { kind: "plugin-page"; path: string }; appearance?: "inline" | "primary" | "secondary" };

export type Block =
	| { type: "header"; text: string }
	| { type: "section"; text: string }
	| { type: "context"; text: string }
	| { type: "divider" }
	| { type: "banner"; title?: string; description?: string; variant?: "default" | "alert" | "error" }
	| { type: "fields"; fields: Array<{ label: string; value: string }> }
	| { type: "meter"; label: string; value: number; max?: number; custom_value?: string }
	| { type: "stats"; items: Array<{ label: string; value: string | number; description?: string }> }
	| { type: "actions"; elements: ActionElement[] }
	| { type: "form"; block_id: string; fields: FormField[]; submit: { label: string; action_id: string } };

export interface Toast {
	message: string;
	type: "success" | "error" | "info";
}

export interface BlockResponse {
	blocks: Block[];
	toast?: Toast;
}

export const ACTION_SAVE_CREDENTIALS = "save_credentials";
export const ACTION_SAVE_BEHAVIOUR = "save_behaviour";
export const ACTION_TEST = "test_credentials";

export interface AccountView {
	status: AccountStatus;
	checkedAt: string;
}

export interface FreePlanUsage {
	used: number;
	total: number;
}

/** The API reports the free plan's usage as text; this reads the two numbers out of it. */
export function parseFreePlanUsage(planName: string | null): FreePlanUsage | null {
	if (!planName) return null;
	const match = /(\d+)\s+of\s+(\d+)\s+comments/i.exec(planName);
	if (match?.[1] && match[2]) return { used: Number(match[1]), total: Number(match[2]) };
	const usedUp = /all\s+(\d+)\s+comments\s+used/i.exec(planName);
	if (usedUp?.[1]) return { used: Number(usedUp[1]), total: Number(usedUp[1]) };
	return null;
}

const NOTICE_TEXT: Record<ApiErrorKind, { title: string; description: string; addCredit: boolean }> = {
	auth: {
		title: "Respectify rejected the email or API key",
		description:
			"Comments are not being checked and follow your normal comment settings. Check the credentials below.",
		addCredit: false,
	},
	no_credit: {
		title: "Your Respectify credit has run out",
		description:
			"Comments are not being checked and follow your normal comment settings until you add credit.",
		addCredit: true,
	},
	free_allowance_exhausted: {
		title: "Your free Respectify comments are used up",
		description:
			"Comments are not being checked and follow your normal comment settings until you add credit.",
		addCredit: true,
	},
	rate_limited: {
		title: "Respectify is limiting requests from this site",
		description:
			"Some comments are not being checked and follow your normal comment settings. Free plans are limited to 30 checks a minute.",
		addCredit: true,
	},
	server: {
		title: "Respectify returned an error",
		description:
			"Some comments were not checked and followed your normal comment settings. Checking resumes by itself when the service answers again.",
		addCredit: false,
	},
	network: {
		title: "Respectify could not be reached",
		description:
			"Some comments were not checked and followed your normal comment settings. Checking resumes by itself when the service answers again.",
		addCredit: false,
	},
	revision_limit: { title: "", description: "", addCredit: false },
	context_not_found: {
		title: "Respectify returned an error",
		description:
			"Some comments were not checked and followed your normal comment settings. Checking resumes by itself when the service answers again.",
		addCredit: false,
	},
};

type LinkAction = Extract<ActionElement, { type: "link" }>;

const ADD_CREDIT: LinkAction = {
	type: "link",
	label: "Add credit",
	target: { kind: "external", url: RESPECTIFY_BILLING_URL },
	appearance: "primary",
};

export function noticeBlocks(notice: Notice | null): Block[] {
	if (!notice) return [];
	const text = NOTICE_TEXT[notice.kind];
	if (!text.title) return [];
	const blocks: Block[] = [
		{
			type: "banner",
			variant: "error",
			title: text.title,
			description: `${text.description} First seen ${notice.since.slice(0, 16).replace("T", " ")} UTC.`,
		},
	];
	if (text.addCredit) blocks.push({ type: "actions", elements: [ADD_CREDIT] });
	return blocks;
}

function accountBlocks(configured: boolean, account: AccountView | null): Block[] {
	const blocks: Block[] = [{ type: "header", text: "Account" }];
	if (!configured) {
		blocks.push({
			type: "section",
			text: "Enter your Respectify email and API key to start. The first 200 comments are free, with no credit card.",
		});
		blocks.push({
			type: "actions",
			elements: [
				{
					type: "link",
					label: "Create a free account",
					target: { kind: "external", url: "https://respectify.ai/register" },
					appearance: "secondary",
				},
			],
		});
		return blocks;
	}
	if (!account) {
		blocks.push({ type: "section", text: "Select Test to check your credentials and see your account." });
		return blocks;
	}
	const { status } = account;
	blocks.push({
		type: "fields",
		fields: [
			{ label: "Status", value: status.active ? "Active" : "Not active" },
			{ label: "Plan", value: status.planName ?? "Unknown" },
		],
	});
	const usage = parseFreePlanUsage(status.planName);
	if (usage) {
		blocks.push({
			type: "meter",
			label: "Free comments used",
			value: usage.used,
			max: usage.total,
			custom_value: `${usage.used} of ${usage.total}`,
		});
	}
	blocks.push({ type: "actions", elements: [{ ...ADD_CREDIT, appearance: "secondary" }] });
	return blocks;
}

function levelOptions(floored: boolean): Option[] {
	const levels = floored ? FLOORED_LEVELS : TOLERANCE_LEVELS;
	return levels.map((level) => ({ value: level, label: LEVEL_LABELS[level] }));
}

function behaviourFields(behaviour: Behaviour): FormField[] {
	const fields: FormField[] = [
		{
			type: "toggle",
			action_id: "checkHealth",
			label: "Assess comment health",
			description: "Rudeness, hostility, weak reasoning and low effort, judged by the levels below.",
			initial_value: behaviour.checkHealth,
		},
	];
	for (const item of HEALTH_ITEMS) {
		const floored = isFlooredItem(item);
		fields.push({
			type: "select",
			action_id: `tolerance_${item}`,
			label: floored
				? `${HEALTH_ITEM_LABELS[item]} (can be stricter, not looser)`
				: HEALTH_ITEM_LABELS[item],
			options: levelOptions(floored),
			initial_value: behaviour.tolerances[item],
		});
	}
	fields.push(
		{
			type: "toggle",
			action_id: "checkSpam",
			label: "Check for spam",
			description: "Turn this off if another plugin already handles spam.",
			initial_value: behaviour.checkSpam,
		},
		{
			type: "toggle",
			action_id: "checkRelevance",
			label: "Check topic relevance",
			initial_value: behaviour.checkRelevance,
		},
		{
			type: "select",
			action_id: "offTopic",
			label: "Off-topic comments",
			options: [
				{ value: "allow", label: "Are okay" },
				{ value: "revise", label: "Ask the commenter to revise" },
			],
			initial_value: behaviour.offTopic,
		},
		{
			type: "text_input",
			action_id: "bannedTopics",
			label: "Undesired topics, one per line",
			multiline: true,
			placeholder: 'Be descriptive: instead of "politics", try "US politics after 1970".',
			initial_value: behaviour.bannedTopics.join("\n"),
		},
		{
			type: "toggle",
			action_id: "checkDogwhistles",
			label: "Check for dogwhistles",
			description: "Coded language that looks innocent but carries a hidden meaning.",
			initial_value: behaviour.checkDogwhistles,
		},
		{
			type: "text_input",
			action_id: "sensitiveTopics",
			label: "Sensitive topics, one per line",
			multiline: true,
			initial_value: behaviour.sensitiveTopics.join("\n"),
		},
		{
			type: "select",
			action_id: "backstop",
			label: "A failing comment that skipped the coaching step",
			options: [
				{ value: "hold", label: "Hold for review" },
				{ value: "reject", label: "Reject" },
			],
			initial_value: behaviour.backstop,
		},
	);
	return fields;
}

export interface SettingsPageState {
	email: string;
	hasApiKey: boolean;
	behaviour: Behaviour;
	account: AccountView | null;
	notice: Notice | null;
}

export function settingsPage(state: SettingsPageState): Block[] {
	const configured = state.email !== "" && state.hasApiKey;
	return [
		...noticeBlocks(state.notice),
		...accountBlocks(configured, state.account),
		{ type: "divider" },
		{ type: "header", text: "API credentials" },
		{
			type: "form",
			block_id: "credentials",
			fields: [
				{
					type: "text_input",
					action_id: "email",
					label: "Email",
					placeholder: "The email on your Respectify account",
					initial_value: state.email,
				},
				{
					type: "secret_input",
					action_id: "apiKey",
					label: "API key",
					has_value: state.hasApiKey,
					placeholder: state.hasApiKey ? "Saved. Leave blank to keep the current key." : "",
				},
			],
			submit: { label: "Save credentials", action_id: ACTION_SAVE_CREDENTIALS },
		},
		{
			type: "actions",
			elements: [{ type: "button", action_id: ACTION_TEST, label: "Test", style: "secondary" }],
		},
		{ type: "divider" },
		{ type: "header", text: "Comment handling" },
		{
			type: "context",
			text: "Off: not checked. Permissive: only extreme problems are sent back. Relaxed: severe problems. Standard (recommended): clear problems. Strict and Zero tolerance: any problem. Only the checks you turn on are billed.",
		},
		{
			type: "form",
			block_id: "behaviour",
			fields: behaviourFields(state.behaviour),
			submit: { label: "Save settings", action_id: ACTION_SAVE_BEHAVIOUR },
		},
		{
			type: "context",
			text: "Holding a comment for review needs Respectify to be the comment moderation provider (Settings, Comments). With another provider selected, choose Reject instead.",
		},
	];
}

export interface WidgetState {
	configured: boolean;
	notice: Notice | null;
	counters: DailyCounters;
}

export function statusWidget(state: WidgetState): Block[] {
	const settingsLink: Block = {
		type: "actions",
		elements: [
			{
				type: "link",
				label: "Settings",
				target: { kind: "plugin-page", path: "/settings" },
				appearance: "inline",
			},
		],
	};
	if (!state.configured) {
		return [
			{ type: "section", text: "Not set up yet. Add your Respectify email and API key." },
			settingsLink,
		];
	}
	const notice = noticeBlocks(state.notice);
	return [
		...notice,
		{
			type: "stats",
			items: [
				{ label: "Checked today", value: state.counters.checked },
				{ label: "Sent back to revise", value: state.counters.revised },
				{ label: "Not checked", value: state.counters.skipped },
			],
		},
		...(notice.length === 0 ? [{ type: "context", text: "Checking comments." } as const] : []),
		settingsLink,
	];
}
