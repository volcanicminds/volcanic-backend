# volcanic-backend, piano operativo

Ultimo aggiornamento: 2 dicembre 2026, piano creato.

## Contesto

Il ramo `v5` di backend, tools, admin e rag è alla `5.0.0` e non è pubblicato (su npm `latest`
il backend è alla 4.0.3). Il lavoro fatto e le sue decisioni stanno in `docs/evo/` (`EVO_STATO.md`
e le fasi); questo file tiene solo il lavoro aperto. Le voci comuni ai quattro pacchetti
(pubblicazione, rami) stanno qui, e i piani di tools e admin le richiamano.

### Decisioni prese

- La pubblicazione su npm è di tutti e quattro i pacchetti insieme, o di nessuno (2 dicembre 2026).
- Su origin va solo `v5`: il push di `develop` e `main` non si fa (`EVO_STATO.md`, «Fuori piano»).

## Fase 1, rilascio della v5

- [ ] **1.1 Pubblicazione su npm dei quattro pacchetti.** Backend, tools, admin e rag a `5.0.0` su
  `latest`, senza alpha e senza `next`, nello stesso giro; il sample torna agli intervalli del
  registro e `npm install` riscrive il lock. Solo su richiesta esplicita. Verifica: `npm view
  @volcanicminds/<pacchetto> dist-tags` dà `latest: 5.0.0` per i quattro, e `npm test` del sample
  passa con le dipendenze prese dal registro.
- [ ] **1.2 `main` passa alla 5.** Se `v5` confluisce in `develop` o lo sostituisce, e quando
  `main` passa alla 5 nei repository che li hanno; decisione del titolare, nello stesso momento di
  1.1. Verifica: `git rev-list --left-right --count origin/main...origin/v5` dà `0 0`.
- [ ] **1.3 Major degli strumenti di sviluppo.** TypeScript 7 (qui `^5.9.3`, su npm 7.0.2), ESLint
  10 (`^9.39.2`, 10.16.0), `globals` 17 (`^16.5.0`, 17.15.0), PGlite 0.6 (0.5.3, 0.6.1); versioni
  lette su npm il 2 dicembre 2026. Verifica: con `DATABASE_URL` su Postgres 18 in Docker,
  `npm run check-all`, `npm test` e `npm run test:e2e:mt:pg` verdi.

## Fase 2, prove aperte

- [ ] **2.1 Misure su macchina dedicata.** Il banco `npm run tune` (T-9.4) rifatto su una macchina
  dedicata con `DATABASE_URL`, così che misuri anche `connections`; le misure di oggi vengono da
  un portatile condiviso e non servono a dimensionare. Verifica: `docs/TUNING.md` riporta la
  misura con la provenienza della macchina dedicata.
- [ ] **2.2 Avvisi su un secondo computer (T-21.2).** Lo stesso amministratore apre la console da
  un secondo computer. Verifica: nel browser l'avviso già visto sul primo non ricompare come
  pop-up e resta nella pagina «Avvisi».

## Fase 3, decisioni e idee

- [ ] **3.1 SAML.** La condizione posta per riaprirlo c'è: `@node-saml/node-saml` 5.2.0 è uscita il
  26 ottobre 2026 (npm, letto il 2 dicembre 2026). Resta la scelta della libreria
  (`EVO_FASE_12.md`, «la libreria, scelta ancora aperta»). Verifica: login SAML contro un IdP di
  prova in Docker, osservato nel browser.
- [ ] **3.2 Collegamento avviato dall'utente già loggato (F48).** Il pulsante «collega il mio
  account» nel profilo, con uno step-up che chiede una riautenticazione fresca. Dopo la 5.0.
  Verifica: con una sessione senza riautenticazione recente il collegamento è rifiutato, con la
  riautenticazione riesce, entrambi osservati nel browser.
- [ ] **3.3 Manifest filtrato per ruolo.** Decidere se la superficie tolta vale il costo: il
  manifest pinnato dell'admin dipenderebbe da chi lo scarica. Verifica: la decisione scritta in
  `EVO_PUNTI_APERTI.md`, con i costi.
- [ ] **3.4 Versionamento delle API.** Idea che nessun piano ha ancora preso. Verifica: una
  proposta con i costi, approvata o scartata.
- [ ] **3.5 SAST su rag e CI del sample.** Restano fuori dalla CI; la CI dei repository è spenta
  per risparmiare minuti, quindi la voce parte quando la CI si riaccende. Verifica: un'esecuzione
  verde su GitHub con il job SAST e quello del sample.
