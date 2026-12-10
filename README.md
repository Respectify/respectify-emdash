# Respectify for EmDash

Comment coaching for [EmDash CMS](https://emdashcms.com). When a commenter writes something rude, off topic or low effort, [Respectify](https://respectify.ai) tells them what is wrong and lets them fix it before it posts.

The first 200 comments are free, with no credit card.

## How it differs from `@emdash-cms/plugin-ai-moderation`

| | AI Moderation (Llama Guard) | Respectify |
| --- | --- | --- |
| What the commenter sees | "Comment submitted for review", or a rejection | What is wrong, in their own words, and a chance to edit |
| What it does with a problem comment | Approves, holds or blocks it | Sends it back to its writer; holds it only if it arrives without being checked |
| What it checks | Safety categories | Rudeness and hostility, weak reasoning, low effort, relevance to the post, undesired topics, dogwhistles, spam |
| Where it runs | Cloudflare Workers AI | The Respectify API, on any EmDash host |

Both can be installed. Only one plugin can be the comment moderation provider, chosen under **Settings → Comments**. Coaching works whichever is chosen. See [Using it with another moderation plugin](#using-it-with-another-moderation-plugin).

## Install

1. Install the **Respectify** plugin from the EmDash plugin registry in your site's admin, and approve the access it asks for.

2. Add the coaching component to your site:

   ```sh
   npm install @respectify/emdash
   ```

   Put it once on every page that renders the comment form:

   ```astro
   ---
   import { Comments, CommentForm } from "emdash/ui/comments";
   import RespectifyCoach from "@respectify/emdash/RespectifyCoach.astro";
   ---
   <Comments collection="posts" contentId={post.data.id} />
   <CommentForm collection="posts" contentId={post.data.id} />
   <RespectifyCoach />
   ```

   EmDash does not let a sandboxed plugin add a script to your pages, so this one line is yours to add. Without it comments are still checked on the server, but commenters get no feedback.

3. Make sure the server has `EMDASH_ENCRYPTION_KEY` set. EmDash uses it to encrypt the API key.

4. In the admin, open **Respectify**, enter your Respectify email and API key, and select **Test**. Create a free account at [respectify.ai/register](https://respectify.ai/register).

To load the plugin from site config instead of the registry:

```js
import respectify from "@respectify/emdash";

emdash({
	sandboxRunner: "@emdash-cms/sandbox-workerd/sandbox",
	sandboxed: [respectify],
});
```

## What happens to a comment

1. The commenter selects **Post Comment**. The component asks the plugin's public `check` route whether the comment is ready.
2. If it is not, the feedback appears above the comment box. The commenter edits and posts again.
3. If it is, the comment is posted through EmDash as usual. The server reuses the result of the check, so a comment is evaluated once.
4. A comment that reaches the server without a check (the script did not run, or something posted straight to the API) is evaluated there. If it fails it is held for review, or rejected if you chose **Reject**.
5. Certain spam is stored as spam.

## Settings

- **Checks.** Comment health, spam, topic relevance and dogwhistles can each be turned off. Only the checks that are on are requested, so you are not billed for the others.
- **Strictness.** Each comment health category has a level: Off, Permissive, Relaxed, Standard, Strict or Zero tolerance. Threats, identity attacks, sexual content and harassment can be made stricter than Standard but not looser.
- **Topics.** List topics you do not want discussed, and sensitive topics where dogwhistles are more likely.
- **Account.** Shows your credit balance or free-plan usage, with a link to add credit.

## If Respectify cannot be reached

The plugin fails open. If the API is down, the credentials are rejected, or the credit or free comments run out, comments follow your site's normal comment settings and commenters see no error. The admin sees a notice on the dashboard widget and the settings page until a check succeeds again.

## Privacy

The plugin sends Respectify the text of the comment and the text of the post it is on. It does not send the commenter's name, email address or IP address.

EmDash requires the `users:read` capability for every comment hook, because the hook's data includes the commenter's email. The plugin reads only the comment text from it.

For rate limiting, the plugin stores a salted hash of the visitor's IP address for five minutes. The IP address itself is not stored.

| Capability | Why |
| --- | --- |
| `network:request` to `app.respectify.ai` | Call the Respectify API |
| `users:read` | Required by EmDash for comment hooks |
| `content:read` | Read the published post's text as context for the check |

## Limits

- A visitor can run 10 checks in 5 minutes. Where the host cannot tell visitors apart, they share 30. One post accepts 60.
- A reply is checked against the post, not against the comment it replies to. Reading other comments would need access to commenters' personal data, which this plugin does not ask for.
- EmDash's comment form needs JavaScript, so there is no separate path for browsers without it.

## Using it with another moderation plugin

If another plugin is the moderation provider, Respectify still coaches commenters and still evaluates unchecked comments on the server, but it cannot hold one for review. Set **A failing comment that skipped the coaching step** to **Reject** in that case.

If two moderation plugins are active and neither has been chosen, EmDash holds every comment until you choose one under **Settings → Comments**.

## Styling

The feedback inherits your site's font and text colour. Override these custom properties to change it:

```css
.respectify-feedback {
	--respectify-border: #7ebaed;
	--respectify-background: #e6f0f8;
	--respectify-color: #13263a;
}
```

Pass `labels` to the component to translate its text.

## Screenshots to take for the listing

1. A rude comment with the feedback shown above the comment box.
2. The revised comment, published.
3. The settings page: account panel and credentials.
4. The settings page: strictness levels.
5. The dashboard widget.

## Develop

```sh
pnpm install
pnpm run typecheck
pnpm run test      # validates the manifest, builds, runs the tests in EmDash's sandbox
pnpm run build
```

## Publish to the EmDash registry

Publishing needs an Atmosphere (AT Protocol) account that will own the plugin, and a public GitHub repository.

1. Set `publisher` in `emdash-plugin.jsonc` to that account's handle or DID. It is a placeholder now.
2. Push this repository to GitHub and add `"repo"` to the manifest.
3. Run:

   ```sh
   pnpm exec emdash-plugin validate
   pnpm exec emdash-plugin login <your-handle>
   pnpm exec emdash-plugin publish
   ```

4. Watch the listing checks with the `emdash-plugin info ... --watch` command that `publish` prints.
5. Publish the component to npm: set `"private": false` in `package.json`, then `npm publish --access public`.

For releases from GitHub Actions, run `pnpm exec emdash-plugin release setup`.

Bump `version` in `package.json` for every release. Changing `capabilities`, `allowedHosts` or `storage` asks every site to approve the plugin again.
