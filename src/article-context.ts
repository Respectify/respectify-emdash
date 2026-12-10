/**
 * Gives Respectify the text of the entry a comment is on, so it can judge
 * relevance and tone in context. The text is read on the server from the
 * published entry; nothing a browser sends is used.
 */

import type { IArticleContext } from "./evaluate.js";
import type { IRespectifyApi } from "./respectify-api.js";
import type { IArticleCache } from "./stores.js";

const MAX_ARTICLE_CHARS = 20_000;
const MAX_DEPTH = 8;

/** The parts of an entry this plugin reads. */
export interface ArticleEntry {
	status: string;
	updatedAt: string;
	data: Record<string, unknown>;
}

/** Reads an entry, or null when there is none to read. */
export interface IContentReader {
	get(collection: string, id: string): Promise<ArticleEntry | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Collects the `text` of every rich-text span below a value. */
function collectSpanText(value: unknown, out: string[], depth: number): void {
	if (depth > MAX_DEPTH) return;
	if (Array.isArray(value)) {
		for (const item of value) collectSpanText(item, out, depth + 1);
		return;
	}
	if (!isRecord(value)) return;
	if (typeof value.text === "string" && value.text.trim()) out.push(value.text.trim());
	for (const [key, child] of Object.entries(value)) {
		if (key !== "text" && typeof child === "object") collectSpanText(child, out, depth + 1);
	}
}

/**
 * Plain text of an entry: its top-level text fields, then the text inside its
 * rich-text fields. Identifiers and URLs are left out.
 */
export function extractArticleText(data: Record<string, unknown>): string {
	const parts: string[] = [];
	const title = data.title;
	if (typeof title === "string" && title.trim()) parts.push(title.trim());

	for (const [key, value] of Object.entries(data)) {
		if (key === "title" || key === "id" || key === "slug") continue;
		if (typeof value === "string") {
			const text = value.trim();
			if (text.includes(" ") && !/^https?:\/\//i.test(text)) parts.push(text);
		} else if (typeof value === "object" && value !== null) {
			const spans: string[] = [];
			collectSpanText(value, spans, 0);
			if (spans.length > 0) parts.push(spans.join(" "));
		}
	}
	return parts.join("\n\n").slice(0, MAX_ARTICLE_CHARS);
}

export class ArticleContext implements IArticleContext {
	readonly #content: IContentReader | undefined;
	readonly #api: IRespectifyApi;
	readonly #cache: IArticleCache;
	readonly #account: string;

	/** `account` identifies the Respectify account, so ids made under another one are not reused. */
	constructor(
		content: IContentReader | undefined,
		api: IRespectifyApi,
		cache: IArticleCache,
		account: string,
	) {
		this.#content = content;
		this.#api = api;
		this.#cache = cache;
		this.#account = account;
	}

	async getArticleId(collection: string, contentId: string): Promise<string | null> {
		if (!this.#content) return null;
		const entry = await this.#content.get(collection, contentId);
		if (!entry || entry.status !== "published") return null;

		const cached = await this.#cache.get(collection, contentId);
		if (cached && cached.updatedAt === entry.updatedAt && cached.account === this.#account) {
			return cached.articleId;
		}

		const text = extractArticleText(entry.data);
		if (!text) return null;
		const articleId = await this.#api.initTopicFromText(text);
		await this.#cache.set(collection, contentId, {
			articleId,
			updatedAt: entry.updatedAt,
			account: this.#account,
		});
		return articleId;
	}

	invalidate(collection: string, contentId: string): Promise<void> {
		return this.#cache.delete(collection, contentId);
	}
}
