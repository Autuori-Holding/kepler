# Translation review

English (`locales/en`) is the source. French, Spanish, German and Japanese are a machine-translated first pass. A native speaker should read each file and mark it reviewed here. Each file's header says it hasn't been reviewed yet; remove that line once someone has.

| Area | Français | Español | Deutsch | 日本語 |
| --- | --- | --- | --- | --- |
| settings | first pass | first pass | first pass | first pass |
| time | first pass | first pass | first pass | first pass |
| notices (pushes and Mac notifications) | first pass | first pass | first pass | first pass |
| chats (plain chats on the phone) | first pass | first pass | first pass | first pass |
| tasks (tasks, projects, sessions, Quick add; Mac and phone) | first pass | first pass | first pass | first pass |
| shell (sidebar, tabs, search, shortcuts, accounts, first run, sign-in, menus and tray) | first pass | first pass | first pass | first pass |
| inbox | first pass | first pass | first pass | first pass |
| calendar | first pass | first pass | first pass | first pass |
| docs (Documents and the document editor) | first pass | first pass | first pass | first pass |
| agents (Agents, plain and Capy chats, Kepler Agent, Voice, Captains, In flight) | first pass | first pass | first pass | first pass |
| channels (the # channel picker in the composers; Mac and phone) | first pass | first pass | first pass | first pass |
| pairing (the phone's full-screen pairing steps, the pairing check, Settings → Pairing; the Mac's Pair a device panel lines in settings) | first pass | first pass | first pass | first pass |
| setup (first run's Convex URL step: "Let Kepler set it up" with a deploy key, its progress and errors, and the folded command-line steps) | first pass | first pass | first pass | first pass |
| leftovers (strings that fell between the batches, in time, settings, shell, agents and docs under a "Leftovers" comment) | first pass | first pass | first pass | first pass |

## Rules

- Keep product and service names as they are: Kepler, Kepler Agent, Captain, Capy, Convex, Slack, Asana, Google, GitHub.
- Keep every `{slot}` exactly. `i18n.test.ts` fails when a translation drops or adds one.
- A plural message (`{ one, other }`) stays plural. Japanese uses only `other`. French uses `one` for 0 and 1.
- French uses vous, as macOS and iOS do, with a no-break space before : ; ? ! and inside « ».
- Spanish uses tú. German uses du, as macOS and iOS do in their own settings. Japanese uses です・ます.
- Dates, weekdays and months never live in a catalog. They come from Intl with `locale()` (src/shared/time.ts).
- Don't glue sentences together from pieces. Give the whole sentence one key with slots, so each language can put the words in its own order.

## What to check by eye

- French: long phrases in narrow places, like German; check the Settings nav, pills and the Time format control.
- German: long compound words in narrow places, such as the Settings nav, pills, buttons and phone row values. Shorten the text, not the layout.
- Calendar: the week view's left gutter (`calendar.new`, `calendar.allDayGutter`) fits about seven Latin letters. That's why French and Spanish say Créer and Crear there, and why the gutter has its own all-day key (Journée, Sin hora, Ganztags).
- 12-hour times: `time.am`, `time.pm` and their short forms, with `time.withPeriod` and its siblings for the order. Japanese puts 午前/午後 first and writes a bare hour as 午後3時; Spanish writes a. m./p. m. with no-break spaces; French and German keep AM/PM, as macOS does in 12-hour time. Check the calendar's hour gutter, where `time.noon` sits too.
- Japanese: the font falls back to the system CJK fonts (`:root:lang(ja)` in styles.css). Look for sentences broken in odd places and for half-width punctuation inside Japanese text.

## Glossary

| English | Français | Español | Deutsch | 日本語 |
| --- | --- | --- | --- | --- |
| Settings | Réglages | Ajustes | Einstellungen | 設定 |
| task | tâche | tarea | Aufgabe | タスク |
| tag | tag | etiqueta | Tag | タグ |
| Inbox | boîte de réception | bandeja de entrada | Posteingang | 受信トレイ |
| workspace | espace de travail | espacio de trabajo | Workspace | ワークスペース |
| device | appareil | dispositivo | Gerät | デバイス |
| sign in / sign out | se connecter / se déconnecter | iniciar / cerrar sesión | anmelden / abmelden | サインイン / サインアウト |
| pair | associer | vincular | koppeln | ペアリング |
| integrations | intégrations | integraciones | Integrationen | 連携 |
| project | projet | proyecto | Projekt | プロジェクト |
| session (a calendar block of tasks) | session | sesión | Session | セッション |
| subtask | sous-tâche | subtarea | Unteraufgabe | サブタスク |
| owner (of a task) | responsable | responsable | zuständig | 担当者 |
| length (of a task or session) | durée | duración | Dauer | 長さ |
| Agents | Agents | Agentes | Agenten | エージェント |
| Calendar | Calendrier | Calendario | Kalender | カレンダー |
| In flight | En cours | En curso | In Arbeit | 進行中 |
| claim code | code de revendication | código de reclamación | Claim-Code | クレームコード |
| Later (the Inbox tab) | Plus tard | Más tarde | Später | あとで |
| archive | archiver | archivar | archivieren | アーカイブ |
| thread (Slack) | fil | hilo | Thread | スレッド |
| chat | discussion | chat | Chat | チャット |
| model | modèle | modelo | Modell | モデル |
| agent | agent | agente | Agent | エージェント |
| skill | compétence | habilidad | Skill | スキル |
| instructions | instructions | instrucciones | Anweisungen | 指示 |
| AM / PM | AM / PM | a. m. / p. m. | AM / PM | 午前 / 午後 |
