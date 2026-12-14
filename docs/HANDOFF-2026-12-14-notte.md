# Handoff, 14/12/2026 notte: verify del sandbox e npm per i task Node

Sessione notturna sul collaudo della demo (`kepler-collaudo-api`, porta 18081): task `task-orders`,
repo `~/cache/kepler-demo/storefront`, comandi `npm test`.

## Il difetto

Ogni tentativo del task cadeva nello stesso punto: il worker scriveva e committava il codice, poi la
verifica dentro il sandbox di engine cadeva con `sh: line 1: npm: command not found`. Tentativi visti
stanotte: worktree `0ac2f42f` (03:21), run `12350bc0` (03:37), run `136bcde0` (03:43). Il codice dei
task era a posto ogni volta: restava l'ambiente della verifica.

## Perché

Il sandbox dell'engine (`crates/swarm-engine/src/engine.rs`, `sandbox_args`) monta un tmpfs vuoto su
`/home` e mette in PATH `/home/autcir/.cargo/bin:/usr/local/bin:/usr/bin:/bin`. Su questo PC node
arriva da mise (sotto `/home`, quindi invisibile nel sandbox) e **npm di sistema non esiste**:
`/usr/bin/node` c'è, `/usr/bin/npm` no, `/usr/lib/node_modules` contiene solo `@playwright`. Ciò che
l'engine rimonta dentro è un elenco fisso di percorsi in `~/.cargo/bin`, `~/.cargo/config.toml`,
`~/.rustup`, `~/.bun/bin` (più l'overlay del registry): `~/.cargo/bin` è il punto di estensione già
previsto dall'engine, ed è il primo in PATH nel sandbox.

## La correzione

Nuovo file `~/.cargo/bin/npm` (755, fuori dai repo): shim che implementa `npm test`, e solo quello.
Legge lo `scripts.test` del `package.json` della cartella corrente con `/usr/bin/node` e lo esegue con
`/bin/sh -c`, restituendo il codice d'uscita. Qualsiasi altro sottocomando esce con 127. Non tocca
repo, engine, né PATH del sistema: sull'host l'npm vero (shim mise) resta quello di default, perché nei
PATH normali `~/.local/share/mise/shims` viene prima di `~/.cargo/bin`.

## Provato

Comando sandbox identico a quello dell'engine (`bwrap --unshare-all --die-with-parent --clearenv
--setenv PATH ... --chdir <worktree> -- sh -c 'npm test'`), lanciato in `systemd-run` con
`MemoryMax=3G`:

- worktree `0ac2f42f` (task-orders): 1 test, pass, uscita 0.
- worktree `136bcde0/task-orders`, commit `15da227` "swarm: orders" (sconto SAVE10): 3 test, pass,
  uscita 0.

## Stato del collaudo

Gli ultimi tentativi (`15da227`, 03:48) sono caduti in verifica prima dello shim (scritto 03:54). Il
codice è commesso e ora passa: senza toccare l'engine, il prossimo tentativo o una nuova run del task
supera la verifica. Per chiudere il collaudo resta rilanciare il task dall'interfaccia (o una nuova
orchestrazione): la correzione già basta, nessun cambio di codice in kepler.

## Per dopo (non fatto)

- Il difetto resta solo su questo PC: un altro ambiente senza npm fuori da `/home` rifarebbe lo stesso
  errore. La cura stabile è dentro l'engine: legare anche l'npm gestito da mise (o la cartella degli
  shims) nel sandbox, o mettere la verifica dei task Node in `node --test`.
- Lo shim in `~/.cargo/bin/npm` copre solo `npm test`: se un task usa `npm ci` o `npm run build` dentro
  la verifica, cade con 127.

## Una lezione per chi riparte

Il pomeriggio era stato perso a dire "bwrap difettoso: setenv failed". Era il mio comando scritto a
mano sbagliato: `--setenv` vuole **due** argomenti (nome, valore), non uno solo (`--setenv A=b` dà
EINVAL, "setenv failed" sempre). L'engine lo chiamava sempre giusto. Un errore di un tool di sistema
si verifica leggendo il sorgente alla riga che stampa, e il comando si ricopia dall'engine, non da
memoria.