Setup takes about five minutes and has one step outside the admin.

1. **Install the plugin** from the registry in your EmDash admin and approve the access it asks for.
2. **Add the coaching component to your site.** EmDash does not let sandboxed plugins add scripts to your pages, so this one line is yours to add:

   ```sh
   npm install @respectify/emdash
   ```

   Then put it once on every page that renders the comment form:

   ```astro
   ---
   import { Comments, CommentForm } from "emdash/ui/comments";
   import RespectifyCoach from "@respectify/emdash/RespectifyCoach.astro";
   ---
   <Comments collection="posts" contentId={post.data.id} />
   <CommentForm collection="posts" contentId={post.data.id} />
   <RespectifyCoach />
   ```

   Without it, comments are still checked on the server, but commenters do not see any feedback.
3. **Make sure `EMDASH_ENCRYPTION_KEY` is set** on your server. EmDash uses it to encrypt your API key.
4. **Connect your account.** [Create a free account](https://respectify.ai/register), then in the admin open **Respectify**, enter your email and API key, and select **Test**.

To change the look of the feedback box, override `--respectify-border`, `--respectify-background` and `--respectify-color` on `.respectify-feedback`.
