# Kepler

![Kepler: a workspace for engineering with coding agents](docs/brand/kepler-banner.png)

Kepler is an open-source desktop workspace for working with engineering agents. Open a repository, launch a Herdr mission in its own worktree, and review the plan, diff, and browser evidence in the same project. Connect n8n to draft, test, and run workflows from that workspace.

[Quickstart](#run-kepler-desktop-from-source) · [Roadmap](docs/kepler-release-plan.md) · [Contributing](CONTRIBUTING.md) · [Report an issue](https://github.com/StudioCentOS/kepler/issues/new/choose)

![Kepler workflow editor showing the graph, node settings, and execution log](docs/kepler-workflows.png)

## Kepler roadmap

Open the [release plan](docs/kepler-release-plan.md) for milestones and acceptance criteria. Run `node scripts/kepler-roadmap.mjs` to open the interactive roadmap on `http://127.0.0.1:4179/` and record comments or task assignments. Read open Codex tasks with `node scripts/kepler-roadmap.mjs --queue`.

## Run Kepler desktop from source

```sh
git clone https://github.com/StudioCentOS/kepler.git
cd kepler
pnpm install --frozen-lockfile
pnpm dev:electron
```

Kepler desktop opens the local workspace using your operating-system session. The desktop backend stores its state in the app data directory. The web server requires a workspace account. Herdr and curl must be available on the same machine to hand browser work to a local agent.

The [team pilot guide](docs/vdo-team.md) covers repository onboarding, Herdr execution, browser checks and review. For desktop development use `pnpm dev:electron` or `bun run dev:electron`. The `dev` script starts the web server.

## Start an agent mission

In Agent Manager, select a project and a local repository. A vertical configures the agent's CLI, specialty, repository scope and acceptance criteria. The agent studies a worktree at the recorded Git commit and receives relevant project memory from the shared Brain. Planning creates a reviewable plan. When you dispatch the plan, Kepler starts eligible steps and waits for prerequisites or required approval.

Open the mission's Brain conversation to find observed execution evidence. Review comments stay with their plan and can be sent to a linked Herdr pane. Review shows the pane that acknowledged the comment. See the [release completion plan](docs/kepler-release-plan.md) for acceptance checks.

## Create and run a workflow

In Agent Manager, open **Projects** from the command palette with **Ctrl+K** or **Cmd+K**. Create a project, then open **Workflows** from the same sidebar. Add a **Manual trigger**, connect a node such as **Select JSON field** or **Project snapshot**, and connect **Output**. The left sidebar contains the node library. **Details** opens the right sidebar with node configuration or the selected execution. The connection editor in Details works from the keyboard.

Use **Test** to run a draft with JSON input. **Publish** saves a runnable graph version. **Executions** shows stored run status and node events. To plan follow-up work, send the graph structure and a question to **Brain collaboration**.

Open **Themes** in Agent Manager or search for a theme by name in the command palette. The canvas, inspector and execution log use the selected theme.

See [workflow behavior, compatibility and known gaps](docs/kepler-workflows.md).

## Edit and run a local workspace

Open **Editor** from Agent Manager. Choose **Open folder** or **Clone GitHub repo**. Use the explorer to open files, **Ctrl+S** to save and **Git diff** to inspect tracked changes and untracked paths. From a Herdr session, **Open worktree** opens the editor with that checkout suggested in the native folder picker. A save with an older revision is rejected if the file changed on disk.

Use **Project tasks and Docker Compose** to run a package's `dev`, `test` or `build` script or to start, inspect and stop its root Compose project. The terminal output panel shows command output and exit codes. Open the reported local port in **Browser**. **Save screenshot for Review** keeps a PNG with the selected mission after browser access is revoked.

In **Brain → Review**, enter the connected GitHub repository, pushed branch and reviewed commit before creating a PR. Kepler compares the current GitHub branch with that commit and checks the PR response before marking the plan delivered.

## Omarchy and Arch

Kepler ships a desktop beta for Arch and Omarchy. Windows and other Linux builds are previews. The phone app isn't part of the open-source release.

Get the x86_64 AppImage or Arch package from [GitHub Releases](https://github.com/StudioCentOS/kepler/releases). For the AppImage, make the file executable and run it. The Arch package also adds Kepler to the application launcher.

From an x86_64 checkout with dependencies installed, run `scripts/build-vdo-arch.sh`. It builds the AppImage and an Arch package under `dist/arch/`, including the Kepler launcher and icon. The Arch package can be installed with `sudo pacman -U dist/arch/kepler-*.pkg.tar.zst`. On Omarchy, open **Kepler** from **Super + Space**.

Kepler and VDO can run side by side. Open **Kepler** for the new workspace or **VDO · Virtual DevOps** for the existing application. Kepler uses a separate profile and starts with a fresh workspace. The workspace key is stored beside the state file and sealed by the system keyring when available. Keep the key and state file together when backing up. A corrupt file is preserved for recovery.

## GitHub and Docker

Open **GitHub & Docker** from Agent Manager. Enter a GitHub repository as `owner/repository` to see pull requests, issues and Actions runs using the account already connected to GitHub CLI. Use **Load containers** to see names, images, status and ports on the local Docker daemon. Container actions include logs, start and stop.

## Browser QA in the Agent Manager

1. Open **Browser** in the top toolbar. Enter an HTTPS URL or the address of a local development server, such as `http://localhost:3000`.
2. Select a running Herdr session. To include an excerpt, highlight text in the page and choose **Attach selection**.
3. For an agent running on the same machine, open a localhost page, choose **Allow local agent**, then choose **Attach browser tools**. Describe the UI behavior you want the agent to check and send the resulting draft from the terminal drawer.
4. Choose **Revoke agent access** when the check is done. Closing the Browser panel also revokes access and clears its temporary site data.

The preview loads one origin per session, including page resources. To switch origins, close and reopen the panel. Local agents can inspect the rendered page, click buttons and links, fill ordinary text fields, and capture a PNG through the generated curl configuration. The temporary configuration belongs to the desktop user and expires when access is revoked. The web edition can open the Agent Manager without an embedded browser.

## Attribution

Kepler includes code from yoji by Firecrawl. See [LICENSE](LICENSE), [NOTICE](NOTICE), and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Project and license

Kepler is maintained by AutCir. It builds on [VDO](https://github.com/autcir/vdo) and [yoji](https://github.com/firecrawl/yoji). See [LICENSE](LICENSE), [NOTICE](NOTICE), and [third-party notices](THIRD_PARTY_NOTICES.md).

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Releases](docs/releasing.md)
