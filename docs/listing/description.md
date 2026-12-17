Most moderation tools decide after the fact: a comment is held, deleted, or the commenter sees "submitted for review" and never finds out why. Respectify works earlier. When someone writes a comment that is rude, off topic or low effort, they see what the problem is, in plain words, before it posts, and they get the chance to fix it. Think of it as an editor's note, not a ban hammer.

**Your first 200 comments are free, no credit card needed.** [Create an account](https://respectify.ai/register).

### What it checks

- **Comment health**: insults, dismissive tone, profanity, harassment, identity attacks, threats, sexual content, logical fallacies and low effort. Each has its own strictness level, from Permissive to Zero tolerance.
- **Relevance**: whether the comment is about the post at all.
- **Undesired topics and dogwhistles**: list the topics you do not want discussed on your site.
- **Spam**: certain spam is filed as spam automatically.

Turn off any check you do not need. You are only billed for the checks that are on.

### How it compares with AI Moderation

| | AI Moderation (Llama Guard) | Respectify |
|---|---|---|
| What the commenter sees | "Submitted for review", or a rejection | What is wrong, and a chance to edit |
| A problem comment is | Approved, held or blocked | Sent back to its writer |
| What it checks | Safety categories | Rudeness, weak reasoning, low effort, relevance, topics, dogwhistles, spam |
| Where it runs | Cloudflare Workers AI | The Respectify API, on any EmDash host |

You can run both. Coaching works whichever one is your site's moderation provider.

### If Respectify cannot be reached

The plugin fails open. If the API is down or your credit runs out, comments follow your site's normal settings and commenters see no error. You get a notice on the dashboard widget.
