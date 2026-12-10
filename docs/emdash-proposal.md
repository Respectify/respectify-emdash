# Proposal: let a comment plugin talk to the commenter

From building the Respectify plugin against EmDash 1.7.1. Each item is something a sandboxed comment plugin cannot do today, what we did instead, and the smallest change that would remove the workaround.

## 1. A rejection cannot carry a message

**Today.** `comment:beforeCreate` returns the event or `false`. `false` becomes a fixed `403 COMMENT_REJECTED "Comment was rejected"`. `comment:moderate` has a `reason`, but only moderators see it.

**Workaround.** A separate public route that the page calls before submitting, plus a server-side record so the comment is not evaluated twice.

**Proposal.** Let `comment:beforeCreate` reject with a reason, the way `content:beforeSave` already does:

```ts
return {
	__emdashSandboxHookResult: true,
	version: 1,
	error: { code: "COMMENT_REJECTED", reason: "Your comment will be read by others as rude." },
};
```

The host would return the reason as `error.message` and name the plugin, as it does for `SAVE_REJECTED`. `CommentForm.astro` already shows `error.message`. A structured `details` field (bounded JSON) would let a plugin return quoted findings as well as a sentence.

## 2. A plugin cannot receive anything from the comment form

**Today.** `createCommentBody` drops unknown fields, and the hook event has only the comment's own fields.

**Workaround.** The pre-check stores its verdict under a hash of the collection, entry and comment text; the hook looks it up. A per-comment token from our API (it stops a revision counting as a new comment) has to travel through the separate route.

**Proposal.** Accept an optional, bounded `pluginData: Record<pluginId, JSON>` in the comment body, and give each plugin its own entry as `event.pluginData` in `comment:beforeCreate`.

## 3. A sandboxed plugin cannot put a script on the page

**Today.** `page:fragments` is trusted-only, and a raw route cannot return JavaScript. A registry plugin that needs any browser behaviour must ask the site owner to add a component.

**Workaround.** An npm package with one Astro component the site owner adds beside `<CommentForm>`.

**Proposal.** Either of:

- A declarative comment-form extension: the plugin names a public route, and `CommentForm` calls it before submitting and renders a validated response (text, quoted text, list). No plugin JavaScript runs in the browser.
- Item 1 on its own. With a rejection reason, no pre-check and no script are needed for the basic case.

## 4. A published comment does not appear until the page is reloaded

This one is not about plugins; we noticed it while testing.

**Today.** `CommentForm.astro` posts the comment with `fetch`, shows "Comment published" and clears the box. `Comments.astro` renders the list on the server and its only script handles reactions, so the new comment is missing until the next page load. A commenter who has just been told their comment was published cannot see it.

**Proposal.** Either of:

- When the response status is `approved`, have `CommentForm` add the comment to the list on the page, or reload the list.
- Have `CommentForm` dispatch an event on success, for example `emdash:comment-created` with the comment's id and status, so a site or a component can refresh the list without depending on the form's markup.

## 5. Smaller things

- **Comment hooks need `users:read`.** A plugin that only reads `comment.body` still has to ask for access to commenter emails. A narrower capability, or a projection that omits personal fields, would let the consent screen say less.
- **A plugin cannot tell whether it is the selected `comment:moderate` provider.** We tell the admin in text to change a setting when another provider is selected. A read-only `ctx.hooks.isSelected("comment:moderate")` would let the plugin adapt.
- **Two moderation providers with no selection hold every comment** ("No moderator configured"), with no admin notice. A dashboard notice would help.
- **`ctx.settings.set()` on a `secret` field throws when `EMDASH_ENCRYPTION_KEY` is missing.** The generated settings form presumably explains this; a custom Block Kit page has to catch it and explain it itself.
- **KV has no expiry.** Short-lived records (rate-limit buckets, verdicts) need a storage collection with an index and a cron sweep.
