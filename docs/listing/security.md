### What is sent to Respectify
The text of the comment and the text of the post it is on. The commenter's name, email address and IP address are never sent.

### Why each permission is needed

| Permission | Why |
|---|---|
| Make network requests to app.respectify.ai | To call the Respectify API, and only that host |
| Read user accounts | EmDash requires it for every comment hook, because the hook's data includes the commenter's email. The plugin reads only the comment text. |
| Read content | To read the post's text as context for the check |

### What is stored
For rate limiting, a salted hash of the visitor's IP address, kept for five minutes. The IP address itself is never stored.

### Reporting a problem
Email admin@respectify.ai. The source is at [github.com/Respectify/respectify-emdash](https://github.com/Respectify/respectify-emdash).
