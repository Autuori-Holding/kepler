# yoji trademarks

yoji's code is licensed under the [Apache License 2.0](LICENSE). That licence covers the code, not the yoji brand: the name "yoji", the yoji logo, the blossom (yoji's flower mark), and the app icon and menu bar glyph. They are Firecrawl's trademarks, and the image files that carry them aren't licensed under the Apache License 2.0. Section 6 of the licence says the same: it gives no permission to use the licensor's names or marks.

## What's fine

- Building, changing and running yoji for yourself, with its name and icons.
- A fork you use to send changes back to this repository.
- Saying what your project is, such as "a fork of yoji" or "based on yoji", in its README, store listing or About window, as long as it doesn't suggest that yoji or Firecrawl makes or endorses it.
- Writing about yoji, with screenshots, in articles, reviews and tutorials.

## A fork you ship to other people

A changed yoji that you publish, through release builds, an app store, a package manager, a download on a website or a hosted service, has to be clearly a different app:

- Give it a name that isn't "yoji" and isn't built on it or confusingly close to it, such as "yoji Pro" or "yoji2".
- Replace the app icon, the menu bar glyph and the blossom with your own.
- Use your own app id, URL scheme, website and release repository.
- Don't present it as the official yoji, or as made or endorsed by Firecrawl.

## Where the name and icons are

| What | Where |
| --- | --- |
| The app's name | `name`, `productName` and `desktopName` in `package.json`; `productName`, `dmg.title` and `nsis.shortcutName` in `electron-builder.cjs`; `app.setName('yoji')` in `src/main/index.ts`, which also names the app's data folder, so a renamed fork keeps its data apart from yoji's; `<title>` in `src/renderer/index.html` |
| The name in the app's text | Menus, windows, Settings, notifications, "yoji Agent" and the privacy page, in `src/main`, `src/renderer` and `convex`. `grep -rn yoji src convex` finds them |
| App id (bundle id) | `scripts/buildConfig.cjs`: the default `dev.yoji.app`, or set `YOJI_APP_ID`. `com.firecrawl.yoji` belongs to official releases, and the build refuses it anywhere else. Windows files the taskbar button and notifications under the same id |
| URL scheme | `protocols` in `electron-builder.cjs` (`yoji://`) |
| Publisher, releases and updates | `vendor` and `maintainer` in `electron-builder.cjs`; its release repository, `firecrawl/yoji` unless `YOJI_RELEASE_REPO` or `GITHUB_REPOSITORY` names another; `.github/workflows/release.yml` and `scripts/release-mac.sh`; `homepage` in `package.json`; the download and GitHub links in `README.md` |
| App icon | `resources/icon.png`, `resources/icon.icns`, `resources/icon.ico`, `resources/icons/`, `src/renderer/src/assets/app-icon.png`, `src/renderer/src/assets/logo.png` |
| Menu bar glyph | `resources/trayGlyph.png`, `resources/trayGlyph@2x.png`, `docs/trayGlyph.svg` |
| The blossom | The petals in `src/shared/agentMark.ts`, drawn by `src/renderer/src/PetalLoader.tsx` and `convex/flower.ts` |
| Website | yoji.sh is yoji's website, and its source isn't in this repository. Give your fork a site and domain of its own, and change the yoji.sh text in `convex/privacy.ts` |

Names that people using the app never see can stay, which keeps upstream changes easy to merge: the `window.yoji` bridge, the `YOJI_*` environment variables, and the names of files, functions and tables.

## Third-party marks

yoji shows other companies' logos only to name the service or model they stand for. They're in `src/shared/brands`, as each company publishes them, and they belong to their owners. Claude models show Anthropic's Claude spark in Clay, the file from Anthropic's press kit. OpenAI's blossom is trimmed to the mark so it fits a small square. Google publishes the Gemini sparkle only as an image, so it's Google's PNG. They aren't licensed under the Apache License 2.0, and showing them doesn't mean that any of these companies makes or endorses yoji.

| Logo | Owner | Where yoji shows it |
| --- | --- | --- |
| Capy | Capy | First run, Settings › Agents, Capy chats |
| Google Calendar, Gemini | Google | First run, Settings › Integrations, Calendar, Inbox; the model picker |
| Slack | Slack Technologies | First run, Settings › Integrations, Inbox |
| Asana | Asana | First run, Settings › Integrations, Inbox |
| ElevenLabs | ElevenLabs | Settings › Integrations (voice input) |
| Claude, Anthropic | Anthropic | "Created with Claude" on tasks; the model picker and Claude chats |
| OpenAI, Grok (xAI), Kimi (Moonshot AI), Z.ai, DeepSeek, Qwen (Alibaba Cloud), MiniMax, MiMo (Xiaomi), Hunyuan (Tencent), LongCat (Meituan), Meta, NVIDIA, Mistral AI, Particle | Each company | The model picker |

A fork may keep a logo where it names the same service, as long as it follows that company's brand guidelines and doesn't suggest the company endorses the fork.

## Anything else

For a use this page doesn't cover, open an issue on [firecrawl/yoji](https://github.com/firecrawl/yoji) and ask.
