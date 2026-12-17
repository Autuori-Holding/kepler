# Self-hosting Kepler

Kepler has two parts: the desktop app, and a backend that holds your data and talks to Google, Slack, Asana and your agents. The backend is a [Convex](https://www.convex.dev) deployment that you own. Nobody else runs a server for you, and your data stays in your deployment.

Kepler ships a desktop beta for Arch and Omarchy. Windows and other Linux builds are previews. The phone app isn't part of the open-source release. The backend still carries a little code that only the phone app uses; [Code the phone app uses](#code-the-phone-app-uses) says what it is and why it stays idle.

Each deployment has one owner, who signs in to it with a Kepler account. Don't share a deployment between people.

## Choose where Convex runs

| | Convex Cloud (default) | Self-hosted Convex |
| --- | --- | --- |
| Setup | Create a project in the dashboard; Kepler sets it up from a deploy key | Run the open-source backend with Docker or as a binary; Kepler sets it up from its admin key |
| Cost | Free plan for personal use (see [Usage](#usage)) | Your own server |
| Upkeep | None | Backups, upgrades and TLS are yours |

Both run the same code. Start with Convex Cloud unless you have a reason to host it yourself.

### Convex Cloud

**From a downloaded Kepler.** Create a project at [dashboard.convex.dev](https://dashboard.convex.dev) and paste its Deployment URL into Kepler's first run. Kepler says it isn't on the deployment yet and offers to set it up: generate a deploy key on that deployment's settings page (Kepler's **Open dashboard** goes there), allow it to deploy code, read and write environment variables and run internal functions, and paste it. Kepler then does what `pnpm run setup` does below, with the backend that ships inside the app: it pushes the functions (`npx convex deploy`), sets the secrets that are missing and the signing keys for Kepler accounts, and makes this computer the owner (a claim code it mints and spends itself, so only the code's hash reaches the deployment). The key stays in memory for that setup and is never saved. The code is `src/main/deploySetup.ts`.

This works with a development or a production deployment: use the deploy key of the one whose URL you entered.

**From source.** If you build Kepler yourself, from `kepler/`, run:

    pnpm run setup

It installs dependencies and runs `npx convex dev --once`, which asks you to sign in to Convex (or start without an account) and creates a project and a development deployment. It writes the deployment's URL to `.env.local`, sets the secrets below that are missing, gives it the signing keys for Kepler accounts (`pnpm auth:keys`), and prints the URL. On a deployment with no owner it mints a claim code, prints it here and nowhere else (the deployment keeps only its hash), and waits for you to confirm the device that enters it; `--no-confirm` skips the confirmation for a headless setup. It never overwrites a variable that is already set, and removes a plain `KEPLER_CLAIM_CODE` an older Kepler left. The script is `scripts/setup.mjs`.

**Started without an account?** Then your deployment is local: it runs on your computer only while `npx convex dev` (`pnpm convex`) runs. Setup starts it and keeps it running until setup ends. After that, keep `pnpm convex` running in another terminal whenever you use Kepler, or the app can't connect.

Use `pnpm run setup`, not `pnpm setup`: pnpm 10 and older read `pnpm setup` as their own built-in command.

**Production.** The development deployment is for working on Kepler. For the data you use every day, deploy to your project's production deployment and set its variables there:

    npx convex deploy
    openssl rand -base64 32 | npx convex env set KEPLER_ENCRYPTION_KEY --prod
    openssl rand -hex 32 | npx convex env set FILE_PROXY_SECRET --prod
    pnpm auth:keys --prod   # the signing keys for Kepler accounts
    pnpm run setup -- --new-claim-code --prod   # prints the code to enter in the app, then waits for you to confirm the device

`npx convex deploy` prints the production URL (`https://<deployment>.convex.cloud`). Enter it in Kepler's first run, then the claim code, which creates your Kepler account and proves the deployment is yours ([README](../README.md#accounts)), and answer y in the terminal when it shows that device. A claim code works once and lasts an hour. Run the same command again to get back in if you lose every device.

`npx convex env set` replaces a value that is already set, so skip any variable you set before: a new `KEPLER_ENCRYPTION_KEY` makes stored tokens unreadable. Piping a value in keeps it out of your shell history and process list. Never pass a secret as an argument.

### Self-hosted Convex

Convex's backend is open source. Its [self-hosting guide](https://github.com/get-convex/convex-backend/tree/main/self-hosted) is the reference. In short:

1. Download its `docker-compose.yml`. On any machine other than the one you use Kepler on, first set `CONVEX_CLOUD_ORIGIN` and `CONVEX_SITE_ORIGIN` to the backend's public https URLs (below). Then run `docker compose up`. The backend listens on port 3210, its HTTP actions on 3211, and the dashboard on 6791, on every network interface. To run without Docker, follow the guide's "Running the binary directly".
2. Generate an admin key: `docker compose exec backend ./generate_admin_key.sh`.
3. In `kepler/.env.local`, set:

       CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210
       CONVEX_SELF_HOSTED_ADMIN_KEY=<the admin key>

4. Run `pnpm run setup`. The Convex CLI uses your backend instead of Convex Cloud.

A downloaded Kepler skips steps 3 and 4: enter the backend's URL in its first run, and when it says Kepler isn't on it yet, paste the admin key from step 2. Kepler sets the backend up the same way.

For anything beyond your own machine, put the backend behind HTTPS and set `CONVEX_CLOUD_ORIGIN` and `CONVEX_SITE_ORIGIN` on the backend container to its public URLs before its first start. Left at their defaults, the backend reports `http://127.0.0.1:3210` as its URL wherever it runs, so Kepler takes it for a backend on your own computer (see [KEPLER_DEV_OPEN](#kepler_dev_open)). Kepler builds OAuth redirect URIs from the site origin, and Google, Slack and Asana need an HTTPS redirect for anything other than `localhost`. The apps sign in to a backend on another computer only over https. Back up the backend's data volume: it holds everything Kepler stores.

## Deployment environment

Kepler reads these from the Convex deployment's environment (`npx convex env set`, or the dashboard's Settings → Environment Variables). None of them go in a `.env` file. `.env.local` only holds the development URL for Vite ([.env.example](../.env.example)).

**Required**

| Variable | What it does |
| --- | --- |
| `KEPLER_ENCRYPTION_KEY` | Encrypts connected accounts' tokens at rest (AES-256-GCM). 32 random bytes in base64: `openssl rand -base64 32`. Keep a copy in a password manager or secret store: tokens stored under one key can't be read with another, so losing it means connecting every account again. To change it, follow [Rotate KEPLER_ENCRYPTION_KEY](#rotate-kepler_encryption_key). Without it, Kepler refuses to connect accounts. |
| `JWT_PRIVATE_KEY`, `JWKS` | The key pair that signs Kepler account sessions (Convex Auth). `pnpm auth:keys` sets both without printing them, and leaves a deployment that already has them alone. `pnpm auth:keys --rotate` replaces them and signs every device out. |

**Set by Convex**

| Variable | What it does |
| --- | --- |
| `CONVEX_SITE_URL` | The deployment's HTTP actions origin (`https://<deployment>.convex.site`). Kepler builds OAuth redirect URIs and Slack file links from it. Convex sets it; you don't. |

**Optional**

| Variable | What it does | Docs |
| --- | --- | --- |
| `FILE_PROXY_SECRET` | Signs the short-lived links Kepler uses to show images and videos from Slack. Needed once Slack is connected. A random value of at least 32 characters: `openssl rand -hex 32`. Kepler won't sign links with a shorter one. | [slack.md](slack.md) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google Calendar. | [google.md](google.md) |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` | Slack mentions and DMs in the Inbox, through your own Slack app. The signing secret checks Slack's event deliveries to `/slack/events`. | [slack.md](slack.md) |
| `SLACK_PKCE` | `1` adds PKCE to Slack sign-ins. Set it only after turning PKCE on in your Slack app, which Slack can't undo. Google and Asana sign-ins always use PKCE. | [slack.md](slack.md#pkce) |
| `ASANA_CLIENT_ID`, `ASANA_CLIENT_SECRET` | Asana tasks and comments in the Inbox. | [asana.md](asana.md) |
| `GEMINI_API_KEY` | Voice input through Gemini Flash while no ElevenLabs key is added in Settings → Integrations. A key from Google AI Studio. | [agents.md](agents.md#voice-input) |
| `FIRECRAWL_API_KEY` | Web search in plain Chats while no Firecrawl key is added in Settings › Chats. A key from firecrawl.dev. | [agents.md](agents.md#web-search-in-chats) |
| `CAPY_API_URL` | A Capy API other than `https://api.capy.ai/api/v1`. A Capy server set in Settings → Agents → Capy → Advanced takes precedence over it. | [agents.md](agents.md#a-non-production-capy-server) |
| `GITHUB_TOKEN` | Lets ship cards in Captain chats see when their pull request lands in a private repository. A read-only token is enough: a fine-grained token with Contents and Pull requests set to Read on those repositories. Public repositories work without it. | [cards.md](cards.md) |
| `KEPLER_ENCRYPTION_KEY_PREVIOUS` | Only while rotating: the old encryption key, so tokens sealed under it still open until they are resealed. | [Rotate KEPLER_ENCRYPTION_KEY](#rotate-kepler_encryption_key) |
| `KEPLER_ALLOW_PRIVATE_URLS` | `1` lets MCP servers and OpenAI-compatible model servers use private and local addresses (`10.x`, `192.168.x`, `*.local`, `localhost` and the like), and `http://` on the backend's own machine. `pnpm run setup` sets it on a local deployment (`convex dev --local`); every other backend needs it set by hand. Set it only on a backend whose network you trust: it lets anyone signed in to Kepler make the backend call those addresses. Without it, Kepler checks the address as written, not where its name resolves (see [Reachability](#mcp-servers-for-kepler-agent)). | [MCP servers](#mcp-servers-for-kepler-agent) |
| `EXPO_ACCESS_TOKEN` | An Expo access token, sent with every phone push. Needed only when the Expo project has Enhanced Push Security on. | [Code the phone app uses](#code-the-phone-app-uses) |

**Development only**

| Variable | What it does |
| --- | --- |
| `KEPLER_DEV_OPEN` | See the warning below. |

**Private integration**

The custom MCP agent described in [agents.md](agents.md), with its house model and built-in docs tools, comes from a private config this repository doesn't include, so an open-source deployment has none of them. Without it, Kepler Agent (⌘J) and AI task drafts run on a model provider you connect in Settings → Models ([agents.md](agents.md#model-providers)).

### KEPLER_DEV_OPEN

> **Warning.** `KEPLER_DEV_OPEN=1` turns the sign-in check off: every caller gets in without an account, and anyone can create the owner account without a claim code. It works only on a local backend, one whose `CONVEX_CLOUD_URL` is `localhost`, `127.0.0.1` or `[::1]` (`npx convex dev --local`); a cloud deployment ignores it. A self-hosted Docker backend started with the default `CONVEX_CLOUD_ORIGIN` counts as local too, wherever it runs: on one that other computers can reach, `KEPLER_DEV_OPEN=1` lets anyone in. Use it only with sample data, on a backend only your own computer can reach.

`pnpm seed`, which wipes a deployment and loads a sample week, runs only on a local backend with `KEPLER_DEV_OPEN=1`, so it can't wipe your real data.

### Rotate KEPLER_ENCRYPTION_KEY

Each stored token names the key it was sealed under, so you can change the key without reconnecting anything. Rotate when the key may have been exposed (someone saw the dashboard's environment variables, or a copy of the environment leaked), or when someone who had access to the deployment no longer should. There's no need to rotate on a schedule. Pipe every value, as below, so no key reaches your screen, shell history or process list.

1. Make the current key the previous one:

       npx convex env get KEPLER_ENCRYPTION_KEY --prod | npx convex env set KEPLER_ENCRYPTION_KEY_PREVIOUS --prod

2. Set a new key, and back it up straight away the way you backed up the first one. Tokens Kepler refreshes from now on are sealed under it.

       openssl rand -base64 32 | npx convex env set KEPLER_ENCRYPTION_KEY --prod --force

3. Reseal every stored token under the new key. It prints counts only, and `failed` should be 0. Running it again is safe.

       npx convex run tokens:reseal --prod

4. Check that nothing is left on the old key. It should print 0.

       npx convex run tokens:staleCount --prod

5. Remove the old key from the deployment, then from your backup:

       npx convex env remove KEPLER_ENCRYPTION_KEY_PREVIOUS --prod

Rotating protects what Kepler stores from now on. A copy of the data exported before the rotation still opens with the old key, so if both may have leaked, also disconnect and reconnect the accounts whose tokens matter most, which replaces the tokens themselves. Disconnecting also revokes the tokens at Google, Slack and Asana.

### Tokens stored by an older Kepler

Kepler binds each token it stores to its place: the table, the field and the row it belongs to. A token copied to another row or field doesn't open there. Tokens an older Kepler stored aren't bound, and they keep working as they are, so updating needs no reseal. MCP server and model server URLs that carry a key (in the query or the path) are now stored encrypted too, with only a masked copy in the clear; ones stored by an older Kepler stay as they were and keep working.

To bind the older tokens and encrypt the older URLs, run the reseal from step 3 above with no rotation, whenever you like. `tokens:staleCount` counts what it would change, so after an update it reads more than 0 until you do, and nothing is wrong meanwhile.

    npx convex run tokens:reseal --prod

Agent connections of kinds Kepler no longer offers keep their old key in the table, unused. `npx convex run agents:forgetRetired --prod` clears those keys.

## MCP servers for Kepler Agent

Kepler Agent can call tools on remote MCP servers. Add one in Settings → MCP servers: **Add MCP server** takes a streamable HTTP URL with an optional Bearer token, or a pasted mcp.json-style config (Cursor's `mcpServers`, VS Code's `servers`, or one entry). Your Convex deployment lists the server's tools and makes every call, and it stores the token encrypted under `KEPLER_ENCRYPTION_KEY`. A fresh deployment has no servers.

- **Reachability.** The server must be reachable from where Convex runs, at a public `https://` URL. Kepler refuses private and local addresses, and doesn't follow redirects. A backend with `KEPLER_ALLOW_PRIVATE_URLS=1` can also reach servers on its own machine or network, such as `http://127.0.0.1:8000/mcp`; `pnpm run setup` sets it on a local deployment, and any other self-hosted backend needs it set by hand. `http://` works only for the backend's own machine (`localhost`, `127.0.0.1`). The same rules hold for OpenAI-compatible model servers.
- **Names that resolve to private addresses.** Kepler judges a URL by its host as written. Convex's runtime resolves the name inside `fetch` and can't pin the address or report it, so a DNS name that resolves to a private address, or is switched to one after the check, isn't caught (names from services such as nip.io are refused). On Convex's cloud the backend runs on Convex's network, not yours. A self-hosted backend whose network can reach private services should block private ranges for its outbound traffic, for example with a firewall rule or an egress proxy, unless you control every MCP and model server you add.
- **Local (stdio) servers aren't supported.** Convex can't start a process, and Kepler Agent also answers from the phone while the Mac sleeps. A pasted config skips `command` entries and says why. To use a stdio server, run it behind a streamable HTTP bridge on a machine Convex can reach.
- **Auth.** Bearer tokens only. OAuth sign-in, custom headers and `${env:…}` placeholders are skipped with the reason.
- **Approval.** Every tool the server lists starts allowed. A tool runs straight away only when it's set to **Always run**, which starts on for read-only tools with no URL or free-text argument. Every other call shows a card with its arguments and **Run**. Once a chat has read your Inbox, docs or another tool's answer, a tool that could send text out asks again, even when it's set to Always run.
- **Settings → MCP servers** shows each server's status, so you can tell when one doesn't answer. Opening the page lists the tools of every server that's switched on, which costs one Convex action and three HTTP requests per server.

## Code the phone app uses

The phone app is built from the same backend, so a few parts of it serve only the phone. They stay in the open-source build and do nothing there, because nothing in it registers a phone:

- `convex/push.ts` sends Inbox notifications to registered phones through Expo's push service. After each Inbox change it looks for a registered phone and stops there when there is none, so it never calls Expo or schedules anything.
- Settings → Devices lists phones that receive notifications only once one is registered, so a phone you don't recognise still shows up there with **Remove**.

You don't need an Expo or Apple account, and no variable in [Deployment environment](#deployment-environment) is for the phone app.

## Usage

Convex's free plan includes 1 million function calls a month (as of November 2026; check [convex.dev/pricing](https://www.convex.dev/pricing)). Kepler is built to stay inside it for one person:

- A deployment with nothing connected makes about 18 calls an hour, from two crons that each run every 10 minutes: one restarts stopped syncs, and one checks the issues In flight lists against Capy, which stops once it finds no Capy key.
- With accounts connected and no app open, syncs back off, and the Capy poll stops. A deployment with four connections measured about 2.5 calls a minute, roughly 110,000 a month.
- An open app costs more, because it syncs more often and runs live queries. The Agents tab with a Captain chat open costs the most (about 45 calls a minute in the same measurement). Hide the window or close the chat when you aren't using it.

The Convex dashboard's Usage page shows your real numbers.

## Build the app

### Mac

The README's [Build the Mac app yourself](../README.md#build-the-mac-app-yourself) has the steps. In short: on an Apple Silicon Mac, `pnpm build:mac` writes a dmg and a zip to `dist/`. Without a signing identity the app is ad-hoc signed, so open it the first time with right-click → Open, and it doesn't update itself.

### Windows and Linux (preview)

The README's [Windows and Linux (preview)](../README.md#windows-and-linux-preview) has the downloads, the steps and the known limits on Linux. In short:

- **Windows:** `pnpm build:win` writes an x64 installer to `dist/`. It isn't code-signed, so SmartScreen shows "Windows protected your PC" the first time you run it: choose **More info**, then **Run anyway**. It never updates itself: to update, download the new installer from the newest release and run it.
- **Linux:** `pnpm build:linux` writes an AppImage, a deb and an rpm to `dist/` (the rpm needs `rpmbuild`). The AppImage needs FUSE 2 (`libfuse2t64` on Ubuntu 24.04). Neither the published previews nor a build you make yourself update themselves: to update, download the new one from the newest release.
- **Secrets:** Windows encrypts your sign-in with DPAPI. Linux encrypts it with your keyring (GNOME Keyring through libsecret, or KDE Wallet) when one runs, and otherwise keeps it in a file only your user can read, with a note in Settings.

Both use the same production deployment as the Mac app.

### Build variables

Set these in your shell, not the deployment:

| Variable | What it does |
| --- | --- |
| `KEPLER_APP_ID` | The app's bundle id. Defaults to `dev.kepler.app`. `com.firecrawl.kepler` is reserved for official releases ([releasing.md](releasing.md)). |
| `KEPLER_SIGN_IDENTITY` | A Developer ID certificate in your keychain, such as `Developer ID Application: Your Name (TEAMID)`. Without it, the build signs with a local identity named "kepler Local Signing" if your keychain has one, and ad-hoc otherwise. |
