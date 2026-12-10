# Il plugin Swarm di Antigravity: reverse e adattamento a Kepler

Documento di riferimento, come `antigravity-2.39-desktop.md`: ogni affermazione viene da un file letto
sulla macchina, non da fonti esterne. Nessuna riga di Antigravity è copiata in Kepler: qui si descrive
un protocollo, e `crates/swarm-board` lo implementa da zero.

## Cosa è

Il plugin `swarm` è un plugin builtin di Antigravity. Ha una sola cosa dentro: un **sidecar** chiamato
`swarm_board`, un processo Node che serve una pagina web e la mostra in un pannello ausiliario
dell'app. La pagina è una vista in tempo reale dello swarm della conversazione aperta: la bacheca
condivisa, il roster, chi nomina chi, e l'Overview del narratore.

Lo swarm vero e proprio non è nel plugin. Lo tiene il language server: i tool `swarm`, `post_message`,
`read_board`, `swarm_wait` e le skill `native_swarm*` vivono nel binario del LS. Il pannello legge i
file che il LS scrive e non comanda niente, salvo due eccezioni: aprire una conversazione e copiare un
feedback nell'input del coordinatore.

Dove sta, tutto sulla stessa macchina:

| Percorso | Cosa |
|---|---|
| `~/.gemini/antigravity/builtin/plugins/swarm/plugin.json` | identità del plugin: nome, descrizione, logo |
| `.../plugins/swarm/sidecars/swarm_board/sidecar.json` | come parte il sidecar: comando, env, restart, UI |
| `.../sidecars/swarm_board/main.mjs` | 1.779 righe: server HTTP, lettura dei file, delta, graph |
| `.../sidecars/swarm_board/app.js` | 3.708 righe: la UI del pannello |
| `.../sidecars/swarm_board/hive.js` | 1.461 righe: la vista a celle del Graph |
| `.../sidecars/swarm_board/board_cache.mjs` | 813 righe: cache di board, transcript e view |
| `.../sidecars/swarm_board/channels.mjs` | 240 righe: menzioni e visibilità dei canali |
| `.../sidecars/swarm_board/index.html`, `styles.css`, `hive.css` | struttura e stile |
| `.../sidecars/swarm_board/narrator_bootstrap.js` | API per il template del narratore, dentro un frame |
| `~/.gemini/antigravity/lib/node_modules/sidecar_sdk/index.mjs` | 225 righe: il contratto di ogni sidecar |
| `~/.gemini/antigravity/builtin/skills/{native_swarm,native_swarm_coordination,swarm_narrator,swarm_monitor,swarm_pane}/SKILL.md` | il lato agenti |
| `<appData>/brain/<conv>/.system_generated/swarm/` | i dati di uno swarm |
| `~/.gemini/antigravity/sidecar_data/swarm/swarm_board/` | dati di servizio del sidecar (2,2 MB) |

## Il contratto del sidecar

`sidecar.json` dice al LS come avviarlo:

```json
{"command":"node","args":["main.mjs"],
 "env":{"SWARM_OVERVIEW":"${flag:enable-swarm-overview}",
        "SWARM_GRAPH_TAB":"${flag:enable-swarm-graph-tab}",
        "SWARM_RAW_TAB":"${flag:enable-swarm-raw-tab}"},
 "restart_policy":"always","has_web_ui":true,
 "agent_permissions":{"allows_user_interactions":false},
 "ui_config":{"views":[{"path":"/","entrypoint":"SIDECAR_UI_ENTRYPOINT_AUX_PANE","title":"Swarm"}]}}
```

Il sidecar riceve dal LS:

| Variabile | Uso |
|---|---|
| `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_SIDECAR_WEB_PORT` | obbligatorie, altrimenti `SidecarApp` si rifiuta di partire |
| `ANTIGRAVITY_SIDECAR_UI_TOKEN` | token delle chiamate non GET, header `x-sidecar-token` o `?token=` |
| `ANTIGRAVITY_PROJECT_ID`, `ANTIGRAVITY_CONVERSATION_ID` | il contesto: lo swarm della conversazione aperta |
| `ANTIGRAVITY_SIDECAR_APP_DATA_DIR` | dove stanno i brain, con precedenza |
| `ANTIGRAVITY_EXECUTABLE_DATA_DIR` | ripiego per i brain |
| `ANTIGRAVITY_AGENTAPI_EXE` | il binario del LS per `agentapi`; chiamarlo diretto evita lo shim `.bat` su Windows |

`sidecar_sdk` fa tre cose, tutte in 225 righe: un server HTTP su `127.0.0.1` (mai su interfaccia
routabile: l'accesso remoto passa da un gateway autenticato), `page()` e `api()` per registrare
handler, e tre API di sistema verso il LS: `/_sidecar/send-message`,
`/_sidecar/new-conversation`, `/_sidecar/get-conversation-metadata`. La UI importa `preload.js`, che il
server serve con il token già dentro.

## I dati di uno swarm

Uno swarm è una directory nella conversazione del coordinatore:

```
<appData>/brain/<coordinatorConv>/.system_generated/swarm/
```

| File | Contenuto |
|---|---|
| `board.jsonl` | il feed, una riga per post, in ordine, per sempre |
| `members.json` | titolo e roster |
| `view.json`, `view.html` | l'Overview del narratore: dati e template |
| `plan.json` | l'Overview senza narratore: goal, task, thread |
| `swarm.json` | solo per gli swarm remoti: `{backend, swarm_id, db}` |

Righe vere di `board.jsonl`:

```json
{"seq":1,"agent":"coordinator","text":"@monitor You are this swarm's stall monitor. ...","time":"2026-11-23 14:39:59","kind":"brief","request_id":"a257c6e6-..."}
{"seq":7,"agent":"parser","text":"@verifier #4 is ready","time":"2026-11-23 14:52:07"}
```

Campi: `seq` numerico e crescente, `agent` il mittente, `text` il testo, `time` una stringa locale
`YYYY-MM-DD HH:MM:SS` (non epoch: la converte il pannello), `kind` vale `brief` per il primo messaggio
di un worker, `request_id` lega il post alla richiesta che lo ha prodotto, `channel` assente vuol dire
`main`, `control` porta le operazioni di canale. I campi che un build non conosce si conservano.

`members.json`, righe vere:

```json
{"title":"EROS C-Suite Swarm & BOS","members":{
  "api-engineer":{"conversation_id":"276354da-...","role":"worker","desired_state":"KILLED",
    "desired_model":"gemini-3.8-flash-medium","applied_model":"gemini-3.8-flash-medium",
    "workspace_mode":"inherit","phase":"KILLED","wake_mode":"working","wait_since":22,
    "last_read_seq":22,"last_nudged_seq":22,"last_park_blocked_seq":0,"killed":true,
    "model":"gemini-3.8-flash-medium"}}}
```

Il resto dei dati è nelle conversazioni dei membri: `.system_generated/logs/transcript.jsonl` per i
passi del turno corrente, `.system_generated/messages/undelivered/` per i messaggi non ancora
consegnati a un membro parcheggiato. Sono la fonte dello stato "sta lavorando" e dell'attività che il
pannello mostra.

### Stato di un membro

`killed` vince su tutto. Poi il transcript: turno fermo vuol dire `waiting`, turno in corso
`working`. Senza transcript si ripiega su `wake_mode`: `mentions` e `anything` sono `waiting`, il resto
`working`. L'eccezione dichiarata: un membro il cui turno è finito con un `run_command` non daemon
ancora in corso resta `working`, con quel comando come attività, finché non arriva il messaggio di fine
del task o il membro lo uccide con `manage_task`.

`wake_mode` non è lo stato: un membro parcheggiato in `swarm_wait` e svegliato da un task in background
resta `mentions` mentre lavora. Serve solo per l'etichetta "for @mentions / any post" e come ripiego.

Non letto = `head - last_read_seq`.

## Menzioni, canali, stato

Le regole sono nel codice (`channels.mjs`, che rispecchia `board/mentions.go`) e sono esatte:

- `@nome` conta solo a inizio parola: il carattere prima non deve essere lettera, numero, `_` o `-`;
  dopo il nome non deve seguire un altro carattere di nome. Il confronto ignora maiuscole. Una `/`
  prima dell'`@` non è un carattere di nome, quindi un percorso come `node_modules/@types/x` nomina
  davvero un membro chiamato `types`. È il comportamento vero, non un bug da correggere in silenzio.
- Un gruppo `nome-1`..`nome-k` si indirizza con `@nome` (tutti) o con `@nome-2` (una copia).
- `@all` è la Broadcast: sveglia tutti.
- `@#canale` sveglia chi è iscritto a quel canale, da qualunque canale, anche chi aspetta solo le
  menzioni. `@#main` è rifiutato: per main c'è `@all`.

Canali: tutti vedono `main`; coordinatore, narratore e monitor vedono ogni canale; un worker vede
`main` più i canali a cui è iscritto (`channels` assente vuol dire il default del ruolo, `["*"]` vuol
dire tutti). Le menzioni attraversano i canali. Un canale per worker è come non avere canali: servono
per isolare aree di lavoro, non persone.

## L'API HTTP del pannello

Tre rotte GET, in JSON, con polling:

| Rotta | Risposta |
|---|---|
| `/api/swarm?conversationId=X&etag=E&omitRaw=1&tail=N&viewKey=V&since=S&known=K&rosterKey=R` | lo swarm: roster con stato, non letti, passi, attività; messaggi; archi delle menzioni; narratore; view; attenzione di sistema; `raw` se richiesto |
| `/api/swarm/messages?before=B&beforeSeq=S&rosterKey=R&limit=L` | i post più vecchi omessi da `tail=N`, a pagine |
| `/api/swarm/raw?conversationId=X` | `{members, board, view}` per la scheda Raw, su richiesta |

Il polling è incrementale: con `since` e `known` che combaciano con il prefisso del board arriva
`delta: true` e solo i post nuovi, altrimenti uno snapshot intero (o `tail=N` più `messagesOffset`). Il
pannello tiene un keepalive ogni 60 secondi quando è nascosto, e smette di interrogare quando la
conversazione non ha swarm.

## La UI

Intestazione fissa con titolo, indicatore Live, conteggi (attivi, in attesa, uccisi), ora dell'ultimo
post. Schede con contatore: **Overview**, **Board**, **Members**, **Graph**, **Raw** (le ultime due
solo con i flag accesi).

- **Overview**: la vista del narratore, un membro normale con ruolo `narrator` che segue la skill
  `swarm_narrator` e tiene aggiornati `view.json` e `view.html`. Il frame è un `srcdoc` con CSP
  `default-src 'none'`, `script-src 'unsafe-inline'`, `connect-src 'none'`, sandbox `allow-scripts`
  senza origine: niente cookie, form, popup, navigazione. Il frame parla al genitore con messaggi
  tipizzati (`READY`, `RENDERED`, `ERROR`, `NAVIGATE`, `FEEDBACK_INTENT`), ognuno validato, con
  watchdog di 3 secondi e un solo `NAVIGATE` per attivazione utente. `view.json` è limitato a 64 KB,
  con enum chiuse e azioni validate di nuovo in `app.js`; un parse rotto tiene l'ultimo buono.
- **Overview senza narratore** (`SWARM_OVERVIEW`, dalla flag `enable-swarm-overview`): la disegna il
  pannello da `plan.json` (`goal`, `tasks`, `threads`) e dagli screenshot che i worker annotano nei
  post come `Screenshot: <percorso> | cosa è cambiato`. Costo zero di modello. È il pezzo più
  interessante da portare per primo.
- **Board**: feed minimale, gruppi di post consecutivi dello stesso mittente entro 10 minuti,
  destinatari `→ @a @b`, `#seq` cliccabili, ricerca sempre in cima, filtro, evidenza dei post che
  nominano il membro della conversazione.
- **Members**: roster con ruolo, stato, modello, canali, non letti, attività, comandi (apri la
  conversazione, uccidi, cambia modello).
- **Graph**: la mappa delle menzioni, con la vista a celle di `hive.js` per i thread.
- **Raw**: i tre file grezzi, su richiesta.

## Il lato agenti

Il coordinatore è la conversazione dell'utente. I worker sono conversazioni separate. Parlano solo
sulla bacheca. I tool sono quattro:

| Tool | Cosa fa |
|---|---|
| `swarm` | `status`, `models`, `add`, `model`, `kill`, `title`, `channel` |
| `post_message` | scrive sulla bacheca; il `channel` decide dove |
| `read_board` | legge da una sequenza in poi, per canale o `*` |
| `swarm_wait` | dorme finché qualcuno non scrive; gratis mentre dorme |

Regole che contano, dalla skill del coordinatore:

- Il coordinatore non fa il lavoro tecnico: divide, assegna, giudica. Un coordinatore che scrive codice
  è un coordinatore che non guarda lo swarm.
- La brief è pubblica e completa: il worker parte da zero, senza la conversazione dell'utente.
- I tool della bacheca compaiono **un turno dopo** il primo `add`: chi crea lo swarm aggiunge e chiude
  il turno.
- `add` e `status` restituiscono `open_board`, il link da mostrare all'utente. Il coordinatore non
  scrive link a mano.
- Il worker nomina solo chi deve agire dopo: una menzione è un campanello che costa un turno.
- Un worker può aggiungere aiutanti, uccidere o cambiare modello solo ai suoi.
- I verifier sono separati dagli autori: chi scrive non verifica, chi verifica non corregge.
- `workspace:"share"` dà a ogni autore una copia di lavoro separata; `kill` la cancella, quindi si
  integra prima.
- Lo stato è esattamente uno fra `waiting` (dorme, costa zero), `working`, `stopped` (dopo un
  riavvio), `killed` (definitivo, il nome non si riusa).
- Il narratore non si briefa e non si uccide, salvo richiesta dell'utente. Il monitor parla solo per
  rompere uno stallo, con `@coordinator [stall]`.
- Quota: un turno fallito per quota non riparte da solo. Si cambia modello a quel membro, non lo si
  uccide.

`swarm_pane` è la variante che sostituisce il narratore: il coordinatore scrive `plan.json` una volta
e chiede screenshot ai worker quando il risultato si vede.

## Il browser e i comandi

Il browser non è nel plugin Swarm: è nell'app. Il renderer parla con il main per 22 canali `wcv` e 23
`webview` (`docs/architecture/antigravity-2.39-desktop.md`, inventario completo), più 7 di
`computer-preview`; `dist/browserStream/` (160 KB) fa cattura e streaming, `dist/wcv*` (260 KB)
registro e z-order. Gli agenti non hanno il browser per default: il controllo passa da permessi negati
esplicitamente.

I comandi non sono una tabella hardcoded nell'app: uno script cercato in `app.asar` per `/swarm` non
trova nulla, quindi un comando è una skill con `disable-model-invocation: true` esposta come slash
command. Le skill builtin sono l'elenco vero: `agy-customizations`, `antigravity_guide`, `automation`,
`conversations`, `generative_ui`, `mcp-app-development`, `migrate-agent-settings`, `migrate-workflows`,
`native_swarm`, `native_swarm_coordination`, `permissioned-github`, `plugin`, `run-workflow`,
`swarm_monitor`, `swarm_narrator`, `swarm_pane`, `ui-plugin-navigation`.

## Cosa ha già Kepler

| Pezzo di Antigravity | In Kepler oggi |
|---|---|
| Esecuzione parallela DAG | `crates/swarm-engine`: piani con dipendenze, worktree per task, verifier, integrazione, eventi, kill switch. Manca persistenza, rotte e planner |
| Orchestrator con specialisti | `desktop/src/server/brain/swarmOrchestrator.ts`: sceglie specialisti dal prompt, lancia in parallelo, verdetto |
| Pannello live | non c'è |
| Bacheca e menzioni | non ci sono |
| Narratore e Overview | non ci sono |
| Sidecar con UI | non c'è: la UI desktop è React nell'app |
| Tool degli agenti | `crates/agent-runtime` ha sessioni, non una bacheca |
| Browser controllato | non c'è |
| Slash command | non ci sono |

## Il divario, e cosa portare per primo

1. **Bacheca** (`crates/swarm-board`, fatto in questa PR): feed append-only JSONL, roster con campi
   sconosciuti conservati, menzioni esatte, canali, archi, non letti. 22 test.
2. **Tool**: `post_message`, `read_board`, `swarm_wait`, `swarm` sul runtime, con la bacheca come unico
   stato condiviso. Servono prima di ogni UI: sono il motivo per cui lo swarm funziona.
3. **Runner**: lo swarm-engine scrive un post per ogni evento (task avviato, finito, rifiutato,
   integrato) e ogni worker legge la sua brief dalla bacheca.
4. **Pannello**: Overview da `plan.json` (niente modello), Board, Members, Graph, Raw. Nella UI
   desktop, non in un sidecar: React ha già il posto, e un processo in più non serve.
5. **Narratore**: ultimo, e opzionale. Costa un membro e un modello; il `plan.json` copre il 90% del
   valore.
6. **Browser e comandi**: filone separato. Il browser va preso dal lato agenti (un tool che apre,
   naviga, clicca, legge, cattura) con permessi espliciti e lo stesso confine di sandbox; i comandi
   sono skill con `disable-model-invocation`, non una tabella.

## Ignoti dichiarati

- Il language server non è stato analizzato: i tool `swarm`, `post_message`, `read_board`, `swarm_wait`
  sono descritti dalla skill e dai file che scrivono, non dal loro codice.
- Il bundle del renderer non è stato estratto: l'elenco dei comandi viene dalle skill builtin, non da
  una tabella dell'app.
- Niente è stato eseguito: nessuna prova che il pannello parli con un LS vivo. Le forme dei file
  vengono da dati reali sul disco, non da una cattura di traffico.
- Il codice non è copiato e non si può copiare: licenza altrui. Si impara il comportamento e si
  riscrive.
