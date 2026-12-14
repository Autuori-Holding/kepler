# Piano del 14/12/2026: tutto dinamico, per progetto e per squadra

Richiesta del titolare: «si fai tutto e poi anche graficamente voglio tutto compreso il meglio di tutte le librerie
installate, non voglio niente statico, tutto dinamico e suddiviso per progetti e team, le automazioni potenti come
antigravity, il brain perfetto, un market perfetto che ci potenzia ogni agente e la hyperkanban taskboard per gestire i
task di ogni progetto».

Ramo `lavoro/tutto-dinamico`. Il codice su ticket chiari lo scrivono operai gratuiti (OpenCode), al massimo due insieme e
con un tetto di memoria. Ogni voce si chiude con una prova nel browser su un'istanza usa e getta.

## Difetti visti il 14/12 nella prova
- La barra mostra ogni progetto due volte (`salernos` e `local/salernos`).
- In alto «13 agents», nella pagina Agents «Roster (0)».
- In alto un agente selezionato, nel compositore un altro.
- Automazioni: solo avvio a mano fra i blocchi. La libreria dei blocchi spinge via la barra.
- La bacheca dei compiti sta dentro Projects: nella barra non c'è.

## Onde
1. **Coerenza per progetto.** Un gruppo per progetto nella barra. Voce «Board» con la HyperKanban: colonne per stato,
   corsie per agente o specialità, filtro per progetto, trascinamento e tastiera. I lavori lanciati dall'Orchestratore
   diventano schede che cambiano stato da sole. La pagina Agents mostra la squadra del progetto scelto. Un solo agente
   selezionato ovunque.
2. **Automazioni.** A tempo e a evento (lavoro finito, lavoro fallito, commit nuovo), in pausa e riprendi, storico, per
   progetto.
3. **Brain.** «Perché ha risposto così», controllo di salute, cartella apribile in Obsidian, mappa del codice.
4. **Market e squadre.** Installazione per progetto e squadra con permessi scritti, collaudo di un agente nuovo, squadra
   proposta al posto dei 13 fissi, esporta e importa squadra, annulla tutto il lavoro di un compito.
5. **Grafica.** Movimento e stati vivi con le librerie presenti (`border-beam`, `thinking-orbs`, `bot-avatars`,
   `affectui`, React Flow), telefono, tastiera, «riduci movimento».

## Idee prese da StarNet (androoAGI/starnet, MIT), chieste il 14/12
Codice nostro. Vista viva «stazione» per progetto e squadra (dopo l'onda 1). Modelli di automazione pronti (onda 2).
Riepilogo di quando non c'eri con tetto di spesa (onda 2). Domanda con opzioni quando il compito è ambiguo (onda 1).

## Fuori, finché non c'è un sì
Le librerie horizonx, libraries.dev, bencho, boardui, beui, transitions.dev, uiarc, kobra ed evilcharts non sono
installate. Sono dipendenze nuove.
