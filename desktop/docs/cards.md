# Cards: kepler:ship and kepler:ask

An agent can ask you for a decision by putting a card marker in its message. Kepler draws a card with buttons for each marker, and a button sends a fixed reply back into the agent's chat as your message. The agent reads that reply like any other message and acts on it.

This page is the spec for agents and for people who write agent prompts. The code that reads markers is `src/shared/ship.ts` and `src/shared/ask.ts`.

**Where cards work.** Kepler reads markers in messages from Capy Captains (see [agents.md](agents.md)).

## Markers

A marker is an HTML comment that holds one JSON object:

    <!-- kepler:ship {"repo":"acme/widgets","number":244,"title":"Speaker and seek bar","sha":"abc1234","summary":"Adds a speaker toggle and a seek bar to the player."} -->

    <!-- kepler:ask {"id":"orbit-post","title":"Publish the Orbit post","summary":"The draft is final and the images are in.","options":[{"label":"Publish","reply":"go on orbit-post"},{"label":"Hold","reply":"no on orbit-post"}]} -->

Rules for both kinds:

- The marker starts with `<!--`, then `kepler:ship` or `kepler:ask`, then the JSON, then `-->`. Spaces and line breaks around the JSON are fine.
- Markdown renderers hide HTML comments, so the rest of the message reads normally in other clients. Kepler removes the markers from the text it shows.
- A message can hold several markers of both kinds. Kepler shows them in order.
- Whitespace inside string fields is collapsed to single spaces.
- Kepler skips a marker it can't read. When that leaves an agent that is waiting on you with no card, the chat shows the reply box instead, and the deployment's logs (`npx convex logs`) carry a warning with the reason. Check your JSON when a card doesn't appear.

## When a card is open

A card stays open until you answer it, the agent asks it again, or the agent closes it with a marker. A ship card also closes once its pull request lands (see below). Put the markers in the message the agent sends when it stops to wait for you (Capy's "needs you"), so Capy shows that it's waiting too.

- Once a card completes, its buttons are gone for good, on every device, and it folds to one line: what you chose, **Answered** with a short note of what you said (**Changes requested** on a ship card), **Replaced** when the agent asked it again (**Superseded** when a ship card came back at a new head), or **Closed by** the agent. A ship card whose pull request landed shows **Shipped**, and one closed on GitHub without landing shows **Closed**.
- Only the card's own reply answers it: `ship it on …` or `no on …` for a ship request, one of the options' replies for a decision, or `<ref>: …` naming the decision (from "Other…" or typed). Batch forms also count, and approve every ship request still open above them: a message that starts with "Ship it all", "ship all" or "approve all" (or ends with "and ship all"), or one that approves, ships or merges "them", "these", "those", "both", "all" or "everything" and says it's about the cards or pull requests ("All of the cards you sent, I approve of them"). A question, or "not", "don't", "hold" or "wait" anywhere in it, approves nothing.
- An approval you type answers a ship card too, and it folds to **Approved**. A message that is only an approval ("ship it", "approve", "ok, merge it", "lgtm, ship it") approves the one ship card you haven't written since, when there is exactly one; with two or more open it approves nothing. One that names its pull requests as well ("ship 623", "ship it on #623", "approve owner/name#623 and #624") approves exactly those. Anything more ("ship it after the copy fix") isn't an approval.
- A later message of yours that names a card answers it in your own words, and it folds to **Answered**: its pull request (`owner/name#123`, `#123`, or the PR's link), a decision's `id`, a token in its title that mixes letters and digits (like a Savee ref, `rUCCgF7`), or its title's lead, the words before any "(", ":" or dash, written out in full. The lead's first two words count too when no other open card shares them, so "heat melt looks great" answers "Heat Melt Type primitive (…)". Names are matched without case. A message that names no card ("yes", "looks good") closes nothing, and only your own messages name a card.
- Typed feedback on a ship card answers it too, without naming it, and it folds to **Changes requested** with a short note of what you said. A message counts as feedback on a ship card when it is your first message since that card was asked, and its title and summary share at least two topic words with what you wrote (words of three letters or more, leaving out common ones such as "the", "should" or "ask", and plural endings), strictly more than any other ship card you haven't written since. So "the model selector should sit on the bottom row like Capy" closes "Agents panel beta (Capy model picker)" and leaves a counter fix asked just before it open. A second message in a row, a message about something else, one that shares a single word by chance, or one that fits two cards equally closes nothing. Decision cards don't take feedback this way: name them, or answer `<id>: …`.
- The agent can close a card itself when it got its answer some other way, with a `kepler:close` marker in a later message of its own (see below). The card folds to **Closed by** that agent. Nothing else the agent does closes a card: not a later message about something else, not a final message, and not Capy no longer saying it needs you.
- A message of yours about something else, or an answer to a sibling card, doesn't close a card.
- If the agent asks the same decision again in a later message (the same `id`, or the same pull request), the older card folds to **Replaced** and the newer one is the live one. A ship card asked again with a different `sha` folds to **Superseded**, with "New head <sha> below". An answer you gave before the re-ask stays on the older card, so feedback that led to the new head still shows **Changes requested** there.
- A ship card follows its pull request on GitHub. Once GitHub says it merged, or its squash commit (a first line ending in `(#<number>)`) is on its base branch while GitHub still shows it open or closed, the card shows **Shipped**, whatever was said about it; a merge through the API can land the commit and fail before it marks the pull request merged, and this still catches it. A pull request closed without landing shows **Closed** if the card was still waiting on you or approved. Kepler's backend checks only the ship cards a chat shows, when it reads the chat: at most 8 pull requests a read, each again after 2 minutes until it lands, and never once it has. Private repositories need `GITHUB_TOKEN` on the deployment ([self-hosting.md](self-hosting.md#deployment-environment)); public ones work without it. A pull request Kepler can't read leaves its card as it is.
- The reply box for Capy's own ask shows only when the agent's newest message carries no card. When it carries one, open or already answered, the cards are the answer, and you can still write in the composer.

## kepler:ship

Asks you to approve or deny shipping one pull request.

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `repo` | string | Unless `pr` or `url` names it | The repository as `owner/name`. A GitHub URL to the repository also works. |
| `number` | positive integer | One of `number`, `pr`, `url` | The pull request number. |
| `pr` | number or string | One of `number`, `pr`, `url` | `244`, `"#244"` or `"owner/name#244"`. |
| `url` | string | One of `number`, `pr`, `url` | The pull request's GitHub link, `https://github.com/owner/name/pull/244`. |
| `title` | string | No | The card's title. Defaults to `owner/name#244`. |
| `summary` | string | No | One sentence on what the pull request does. |
| `sha` | string | No | The head commit you're asking about, 7 to 40 hex characters. The card shows the first 7. |

The marker is skipped when it isn't a JSON object, names no pull request, has a `repo` that isn't `owner/name`, or has fields that name different pull requests. A second marker for the same pull request in one message is ignored.

**What comes back.** Approve sends `ship it on owner/name#244`. Deny sends `no on owner/name#244`. Kepler also counts a message you type yourself that starts with either phrase as the answer. Approve means approved, not shipped: the agent still does the merge, and should check that the head commit still matches `sha` first. Once the pull request lands, the card shows **Shipped** by itself, so the agent doesn't need to close it.

## kepler:ask

Asks you to approve something or to choose between options.

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `id` | string | `id` or `title` | A short name for the decision. Default replies name it, so keep it unique within the message. |
| `title` | string | `id` or `title` | The card's title. Defaults to `id`. |
| `summary` | string | No | One or two sentences of context. |
| `options` | array | No | Up to 5 choices. Later ones are dropped. |
| `options[].label` | string | Yes, per option | The button text. |
| `options[].reply` | string | No | The exact message the button sends. Defaults to `<label> on <ref>`. |
| `options[].primary` | boolean | No | Marks the main choice, shown first. Defaults to the first option. |
| `other` | boolean | No | `true` adds an "Other…" choice where you type your own answer. |
| `images` | array | No | Pictures of what's being decided, shown as thumbnails above the options. Up to 6; later ones are dropped. Each is `{"src","alt"}` or a bare `src` string. |
| `options[].image` | object or string | No | A picture of what this option picks, `{"src","alt"}` or a bare `src`. It shows with the option's label under it. |

`<ref>` is the `id`, or the `title` when there is no `id`.

**Pictures.** `src` is an `https://` URL, or a Capy Drive file as `drive://<location>/<path>` (`~/.capy/drive/<location>/<path>` also works). A drive picture only loads when the agent attaches that drive file to the same message: Kepler matches it to the message's drive references by location and path, else by path, else by a file name that only one attachment has, and then loads it through Capy's link to that attachment. Those attachments don't show again as files under the message. `alt` says what the picture shows; it defaults to the file name. A picture Kepler can't load (a drive file that wasn't attached, an `http://` or `data:` URL, a dead link) shows its `alt` text instead, and the card works as usual; a bad picture never makes the marker unreadable. Clicking a thumbnail opens it full size, with the option's name as the caption: on the Mac the arrow keys move between the card's pictures and Esc closes; on the phone you swipe between them and swipe down to close.

Without `options`, the card offers **Approve**, which sends `go on <ref>`, and **Deny**, which sends `no on <ref>`.

The marker is skipped when it isn't a JSON object, has neither `id` nor `title`, has `options` that isn't a list, or lists options none of which has a `label`. Options that repeat an earlier label or reply are dropped. A second marker with the same `id` (or the same title, when there is no `id`) in one message is ignored.

**What comes back.** The chosen option's `reply`, sent as your message. Under "Other…", Kepler sends `<ref>: <what you typed>`, and a message you type yourself in that form answers the card too, with or without `other`. A reply that starts with `no on ` shows the card as declined, and any other reply shows it as chosen. Kepler matches replies case-insensitively and ignores extra spaces, so a reply you type yourself counts too.

## kepler:close

Closes an open card the agent got its answer to some other way, for example when you answered in words that don't name the card. Put it in a later message of the agent's own:

```
<!-- kepler:close {"id":"tasks-width"} -->
<!-- kepler:close {"repo":"lumen/site","number":244} -->
```

`id` names a decision (its `id`, or its title when it had none); `repo` and `number` name a ship request. The card folds to **Closed by** the agent, with when. A marker names one card; use one per card. It closes only cards asked in earlier messages, and never one you already answered. Kepler doesn't show the marker, and a message that is only close markers doesn't show at all.

## Writing good cards

- One decision per card. Use `kepler:ask` with options rather than asking several questions in one card.
- Make replies unambiguous to the agent. A fixed reply like `go on orbit-post` is easier for the agent to act on than free text.
- Keep the readable part of the message complete without the cards, so it still makes sense in clients that don't draw them.
