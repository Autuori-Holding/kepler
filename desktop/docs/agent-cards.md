# Cards: asking for a decision from any agent

An agent can ask the person to approve a pull request, or to pick between options, by putting a marker in its message. Kepler draws each marker as a card with buttons. A tap sends a fixed reply as the person's next message, and the agent acts on that reply.

The markers are HTML comments, so a chat that doesn't know them (Capy's, GitHub's) hides them. Keep a readable question in the message as well, such as "Ship or hold #244?"

Kepler draws cards in Capy Captain chats.

## Ship a pull request

```
<!-- kepler:ship {"repo":"acme/app","number":244,"title":"Speaker and seek bar","sha":"abc1234","summary":"Adds a speaker toggle and a seek bar to every audio player."} -->
```

| Field | |
|---|---|
| `repo` | `owner/name`, or the repository's GitHub link. It can be left out when `pr` or `url` names it. |
| `number`, `pr` or `url` | The pull request: `244`, `"#244"`, `"acme/app#244"` or its GitHub link. When several are given, they must name the same pull request. |
| `title` | The pull request's title. Without it the card shows `repo#number`. |
| `summary` | One sentence on what shipping it does. |
| `sha` | The head commit you're asking about, 7 to 40 hex characters. The card shows the first 7. |

The card offers **Approve** and **Deny**. They reply `ship it on acme/app#244` or `no on acme/app#244`. The reply doesn't carry the sha, so check that the pull request's head is still the commit you asked about before you merge.

## Ask for a decision

```
<!-- kepler:ask {"id":"launch-post","title":"Publish the launch post","summary":"It's ready on staging.","options":[{"label":"Publish","reply":"go on launch-post","primary":true},{"label":"Hold","reply":"hold launch-post"}],"other":true} -->
```

| Field | |
|---|---|
| `id` | A short id the replies name. Without it the title is used. |
| `title` | What is being decided. `id` or `title` is required. |
| `summary` | One sentence of context. |
| `options` | Up to 5 `{ "label", "reply", "primary" }`. `reply` is the exact message a tap sends; without it the tap sends `<label> on <id>`. The `primary` option, or else the first, leads. Without `options`, the card offers Approve (`go on <id>`) and Deny (`no on <id>`). |
| `other` | `true` adds a free-text answer, sent as `<id>: <what they wrote>`. |

## Rules

- Put the JSON on one line inside the comment, as plain JSON. Never put `-->` in a string.
- Use one marker per pull request or decision. Several markers give one card each, in order. A repeated pull request or id is ignored.
- A broken marker (not JSON, or missing what it needs) is skipped, and the rest of the message still shows.
- A card stays open until its own reply arrives, a message of theirs names it, you ask it again (the same `id` or pull request, which folds the old one to Replaced), or you close it with `<!-- kepler:close {"id":"<id>"} -->` (or `{"repo":"<owner/name>","number":<n>}` for a ship request) in a later message. Use the close marker when you got the answer some other way. Answering a sibling card, writing about something else, a final message, or close_ask doesn't close it. Typed feedback on a ship card also closes it: their first message after the card, when it shares at least two topic words with that card's title and summary and more than with any other open ship card (see [cards.md](cards.md)). An approval they type closes a ship card as Approved: "ship it" alone when it's the only ship card they haven't written since, or one that names the pull request ("ship 244"). A ship card also folds to Shipped by itself once its pull request merges or its squash commit is on the base branch, so there's no need to close it after you merge (see [cards.md](cards.md)). Once complete, it folds to one line on every device: what they chose, Answered with what they said (Changes requested on a ship card), Replaced (Superseded when a ship card comes back at a new sha), Shipped, or Closed by you.
