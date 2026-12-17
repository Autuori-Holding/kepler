# Agents

The Agents tab shows chats with external agents next to your tasks, calendar and inbox. You can read and answer them, send files, approve their decisions on [cards](cards.md), and see their open work in **In flight**.

## What you can connect

Capy is the one agent you can connect. Connect it in Settings → Agents, or in the Agents step of first run. Kepler stores its key encrypted in the deployment, so connecting needs no redeploy.

### Capy Captains

Kepler lists your [Capy](https://capy.ai) Captains, their crews and their chats. It shows when a Captain needs you, draws Capy's question forms and Kepler's ship and decision cards, and lists the issues the Captains track under In flight.

To connect Capy:

1. In Capy, open Settings → API and create an API key for yourself. Captains are per person, so the key must act as you, not as a service user.
2. In Kepler, open Settings → Agents, paste the key under Capy and press Connect. Kepler checks it with Capy and stores it encrypted.
3. Open the Agents tab. Your Captains appear within a few minutes.

`CAPY_API_URL` points Kepler at a Capy API other than `https://api.capy.ai/api/v1`. Most people never set it.

#### A non-production Capy server

Most people skip this. Settings → Agents → Capy → **Advanced** has a **Capy server** for a Capy environment other than production, such as a staging Capy. It's closed and empty by default, and while it's empty Kepler talks to Capy exactly as it always has.

- It takes two `https://` addresses, both or neither: the **web address** (for example `https://capy.example.com`), where Capy pages, links and stock Captain avatars come from, and the **API address** (for example `https://api.capy.example.com/api/v1`). Capy documents only production's pair, and its API moved off the web address once already, so Kepler doesn't guess one from the other.
- The server is saved with the key. Changing it needs the key again, and a key made on one Capy is turned down by any other, so the error names the server that refused it.
- Kepler seals the server's API address inside the encrypted key (`convex/adapters/capy.ts`). If the stored server ever stops matching it, Kepler refuses to use the key instead of sending it anywhere else, until you enter it again.
- Links to threads, issues, Drive and Capy's settings open on the web address in both apps. Links on `capy.ai` still open from chat text too.
- The phone app has no Capy key settings. It follows the server saved from the Mac.
- Sending a file to a Captain from the Mac works only if that Capy hands out upload links on Capy's own file bucket, because the Mac sends files only to upload hosts it knows (`src/main/guard.ts`). The phone app has no such list.

Which API Kepler calls: the Capy server's API address when one is set; otherwise `CAPY_API_URL`; otherwise `https://api.capy.ai/api/v1`.

Capy has no push, so Kepler polls it. The poll runs only while a Kepler app is open, and stops while nothing is listening. A message you send from Kepler is a normal message in the Captain's Capy thread.

### Model providers

Settings → Models connects a plain model API that runs Kepler's own features: Kepler Agent (⌘J) and AI task drafts. Add an Anthropic or OpenAI key, or any OpenAI-compatible server with its base URL (and a key if it needs one). A base URL must be public and `https://`. A server on a private network, or on the backend's own machine such as Ollama at `http://localhost:11434/v1`, works with `KEPLER_ALLOW_PRIVATE_URLS=1`, which `pnpm run setup` sets on a local deployment ([self-hosting.md](self-hosting.md#mcp-servers-for-kepler-agent)). Kepler checks the key by listing the provider's models, then stores it encrypted in the deployment, and you pick which model to use.

Kepler Agent asks every model for one JSON object per step, on every route. Models sometimes call a tool in the markup they were trained on instead, such as Anthropic's `<invoke>` tags or a `<tool_call>` tag. Kepler reads those calls and runs them like any other step, and no answer, in Kepler Agent or in Chats, ever shows tool-call markup outside a code block. That holds for a reply that stops partway through a tag too, such as one that ends in `</`.

Each reply, in Kepler Agent and in Chats, runs on your Convex deployment as one scheduled run, so leaving the chat, switching tabs or closing the app never stops it, and it is there when you come back. If that run ends without finishing its reply (a deploy, a crash, Convex's ten-minute limit), the reply shows "This reply stopped before it finished. Ask again?" straight away, your next message goes through instead of waiting behind it, and the server marks it as stopped within 11 minutes (`convex/turns.ts`).

### Web search in Chats

Plain chats in Agents › Chats can search the web and read pages on every model, through [Firecrawl](https://firecrawl.dev). Add a Firecrawl key in Settings › Chats, or set `FIRECRAWL_API_KEY` on the deployment ([self-hosting.md](self-hosting.md#deployment-environment)). Web search is on while a key is there, and the switch in Settings › Chats turns it off.

- A chat searches when a question needs something recent or something that may have changed since the model's training, and its answer links the pages it used.
- Each search and each page it reads shows as a step on the reply. Once the reply finishes, the steps fold into one line ("Worked for 12 seconds").
- An Anthropic or OpenAI key, or an OpenAI-compatible server, gets the tools through its own tool calling. The house model, and a server that refuses tool calls, get them as a text protocol instead.
- One reply makes at most 10 Firecrawl requests, over at most 5 rounds of calls. After that, the model has to answer with what it found.
- Without a key, the model says its answer may be out of date and tells you where to add a key.
- A build can also provide web search itself, through its overlay (`web` in convex/overlay.ts), on the agent connection's token. It's used only while no key is set, and Settings › Chats shows it as "Provided by your workspace" with no key field. If the workspace refuses, chats say they can't search yet and try again an hour later. An open-source build has no such overlay, so it searches only on a key.

### Voice input

The mic in every composer records a clip and the deployment transcribes it. Kepler keeps no audio. It uses, in order:

1. **ElevenLabs Scribe**, on your own API key. Add it in Settings → Integrations → ElevenLabs. Kepler checks it with ElevenLabs, then stores it encrypted in the deployment. A key limited to speech to text works.
2. **Gemini Flash**, on the deployment's `GEMINI_API_KEY` ([self-hosting.md](self-hosting.md#deployment-environment)), a key from Google AI Studio.

With neither, the mic says voice input needs a speech key and links to Settings → Integrations.

### A custom MCP agent

The code also has a connection to a custom agent that speaks MCP over HTTP with OAuth. Firecrawl uses it with an internal agent whose server isn't public, so an open-source deployment leaves it off and its variables unset ([self-hosting.md](self-hosting.md#deployment-environment)).

### MCP servers

MCP servers give Kepler Agent tools; they aren't agents with chats of their own. Add one in Settings → MCP servers ([self-hosting.md](self-hosting.md#mcp-servers-for-kepler-agent)).

## Agent adapters

Agents connect through one adapter interface, `src/shared/agentAdapter.ts`, so every agent shares one chat list and one set of features. Capy is the one built-in adapter (`convex/adapters/capy.ts`).

Each adapter declares what its agent can do: start a thread, send files, return media, ask structured questions, say it needs you, run a crew, track work items, and cancel a run. Kepler shows only what the agent supports. In flight, for example, appears only when an agent tracks work items.

[CONTRIBUTING.md](../CONTRIBUTING.md#agent-adapters) says how to propose an adapter.
