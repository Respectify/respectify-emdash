### What does it cost?
The first 200 comments are free, with no credit card. After that you buy comments in blocks, with optional automatic top-up. See [respectify.ai](https://respectify.ai) for current prices.

### Do I need to change my theme?
Yes, one line: add the `<RespectifyCoach />` component next to your comment form. See Installation.

### Can I use it with the AI Moderation plugin?
Yes. Only one plugin can be the moderation provider (Settings → Comments), but coaching works either way. If another plugin is the provider, set "A failing comment that skipped the coaching step" to **Reject**.

### What happens if someone posts without the coaching step?
The comment is checked on the server. If it fails, it is held for review, or rejected if you chose Reject.

### Does it check replies against the comment they reply to?
No. Replies are checked against the post. Reading other comments would need access to commenters' personal data, which this plugin does not ask for.

### Is there a limit on checks?
A visitor can run 10 checks in 5 minutes, and one post accepts 60.
