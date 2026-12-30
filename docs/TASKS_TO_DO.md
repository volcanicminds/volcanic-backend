# volcanic-backend, piano operativo

Ultimo aggiornamento: 30 dicembre 2026, fatta la 1.3 tranne TypeScript 7, chiuse la 4.5, la 4.7, la 4.8, la 4.9, la 4.10 e la 4.11, con le prove su Postgres 18 e Docker;
29 dicembre 2026, chiuse la 4.1, la 4.2, la 4.3, la 4.4 e la 4.6; 28 dicembre 2026, fase 4 dalla revisione del codice; 2 dicembre 2026, piano creato.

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
- [!] **1.3 Major degli strumenti di sviluppo.** TypeScript 7, ESLint 10, `globals` 17, PGlite.
  Bloccata da: un `typescript-eslint` che accetti TypeScript 7. Verifica: con `DATABASE_URL` su Postgres 18 in Docker,
  `npm run check-all`, `npm test` e `npm run test:e2e:mt:pg` verdi.
  - [x] TypeScript 6.0, ESLint 10.17, `globals` 17.15, PGlite 0.5.17. 30 dicembre 2026: `npm run check-all`
    senza errori; su Postgres 18 in Docker 769 test del database, 1145 di libreria, 73 delle
    migrazioni, 2 di budget e 126 di `test:e2e:mt:pg`, tutti verdi.
  - [!] TypeScript 7: `typescript-eslint` 8.79.0 accetta `<6.1.0` (npm, 30 dicembre 2026).
  - PGlite 0.6 contiene PostgreSQL 19, la produzione è sul 18: i test accetterebbero SQL che il 18
    rifiuta. PGlite resta sulla 0.5, l'ultima linea con il 18, in versione esatta insieme a
    `pglite-pgvector`, che ne pretende una sola.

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

## Fase 4, revisione del codice

Le sigle dopo ogni passo (`AUTH-1`, `CORE-5`) sono quelle del rapporto di revisione del 28 dicembre
2026. Una voce si chiude quando lo script della prova dà l'esito opposto, il caso è un test del
pacchetto e la documentazione descrive la regola. Le modifiche allo schema riscrivono la migrazione
che possiede la tabella.

- [x] **4.1 Utenti e operatori.** Creazione, modifica, blocco e cancellazione degli account seguono
  le stesse regole da ogni rotta. Verifica: `npm run test:lib` e `npm run test:db` verdi con i casi
  nuovi.
  - [x] AUTH-1: la registrazione assegna solo il ruolo pubblico, qualunque cosa chieda il corpo.
  - [x] AUTH-2: un account creato senza password non ha una password utilizzabile.
  - [x] AUTH-3: collegare un'identità esterna segue le regole delle altre modifiche a un
    amministratore o al fondatore.
  - [x] AUTH-6: le operazioni riuscite su password, conferma e token rispondono `ok: true`.
  - [x] AUTH-7: riaccendere, modificare o eliminare un token di integrazione amministratore richiede
    il ruolo amministratore.
  - [x] AUTH-8: `/auth/unregister` richiede un'autenticazione recente e rifiuta fondatore e ultimo
    amministratore.
  - [x] AUTH-11 (con DATA-11): `PUT /users/:id` non scrive il blocco, che ha le sue rotte; un account
    bloccato è rifiutato alla richiesta successiva, chiunque abbia scritto la riga.
  - [x] AUTH-12 (con DATA-7): l'e-mail modificata è normalizzata come in creazione.
  - [x] AUTH-20: password oltre 72 byte rifiutate, spazi e Unicode ammessi.
  - [x] CORE-31: bloccare un operatore inesistente risponde 404.
  - [x] Una scrittura legge solo il corpo della richiesta, mai la query, e accetta solo i campi che la
    rotta dichiara, nei due piani.
  - [x] Chi impersona un utente non è trattato come l'utente stesso: non gli dà credenziali, non ne
    cambia l'indirizzo e non assegna il ruolo amministratore.
  - [x] Il collegamento a un provider segue l'account anche quando il suo identificativo ruota.
  - [x] Bloccare un account chiude le sue sessioni nei due piani, e lo sblocco non le riapre.
  - [x] Cambiare l'indirizzo annulla il codice di ripristino e il segreto di conferma già inviati.
  - [x] Un nome utente già preso risponde 409, e la registrazione pubblica non lo rivela.
  - [x] Un account che non esiste risponde 404 su ogni rotta di `/users/:id`.
  - [x] Una modifica può dichiarare la `version` letta: se la riga è cambiata, 409.
  - [x] L'indirizzo del primo amministratore è verificato prima di creare un tenant e all'avvio.
  - [x] Togliere l'ultimo amministratore di un tenant risponde 409 con un codice, come sulla
    piattaforma.
  - [x] `docs/AUTHORIZATION_MODEL.md` descrive le regole in vigore.
  - [x] Un errore del database non mostra la sua SQL al client.
  - 29 dicembre 2026: i dodici punti senza sigla vengono da una revisione indipendente con
    l'applicazione avviata. `test:lib` 1.058 prove verdi, `test:db` 531 (24 saltate, chiedono
    `DATABASE_URL`), `test:migrations` 27 (22 saltate), `check-all` verde. Gli script della revisione
    danno l'esito opposto, i 25 difetti piantati nel codice sono tutti colti dalle prove. Non eseguiti
    su Postgres: la corsa fra due rimozioni e `test:e2e:mt:pg`.
  - Le rotte con cui un amministratore dà una credenziale a un altro account (ripristino della
    password, ripristino del secondo fattore, collegamento a un provider) chiedono un accesso recente.
  - L'indice unico sull'indirizzo sta nelle migrazioni iniziali: i database locali si ricreano. Un
    `ADMIN_PASSWORD` che la regola rifiuta ferma l'avvio quando il primo amministratore va creato. Un
    progetto con un `userManager` o `systemUserManager` proprio implementa `keepingLastHolder`.
  - 30 dicembre 2026, due difetti visti dalla console su un backend avviato: la modifica di un
    amministratore che rimanda il ruolo `admin` già suo rispondeva 403, e il corpo della modifica
    dichiarava una `password` che nessuna modifica scrive. La prima passa, il corpo della modifica è
    uno schema proprio (`userUpdateBodySchema`, `systemUserUpdateBodySchema`) e il manifest mostra la
    password nella sola creazione.
- [x] **4.2 Sessioni, flussi di accesso e segreti.** Una sessione appartiene al browser che l'ha
  aperta, ogni segreto si può ruotare, ogni tentativo ha un tetto. Verifica: `npm run test:lib` e
  `npm run test:db` verdi con i casi nuovi; flusso OIDC provato con un provider finto.
  - [x] AUTH-4: il ritorno da un provider esterno vale solo per il browser che lo ha completato
    (`returnCode` monouso).
  - [x] AUTH-5: cambiare o ripristinare la password chiude le altre sessioni.
  - [x] AUTH-9: i tentativi sul codice TOTP hanno un tetto per account.
  - [x] AUTH-10: ogni riuso di un refresh token speso chiude la sessione.
  - [x] AUTH-13: attivare il secondo fattore richiede un'autenticazione recente.
  - [x] AUTH-14: il logout verifica la firma del token.
  - [x] AUTH-15: i tempi di risposta del login non distinguono un indirizzo noto da uno ignoto.
  - [x] AUTH-16: le richieste anonime non esauriscono i codici di una persona.
  - [x] AUTH-18 (con DATA-12): token di ripristino e conferma salvati come hash, con scadenza, a uso
    singolo.
  - [x] AUTH-19: la chiave dei segreti MFA si può ruotare (`MFA_DB_SECRET_PREVIOUS`).
  - [x] AUTH-21: cookie di sessione `Secure` fuori da sviluppo e test.
  - [x] CORE-3 (con AUTH-17): un guasto del livello dati durante l'autenticazione è un errore del
    server, mai un 401 o un accesso anonimo.
  - 29 dicembre 2026: `test:lib` 1.042 prove verdi, `test:db` 524 (24 saltate, chiedono
    `DATABASE_URL`), `test:migrations` 27 (22 saltate), `check-all` verde. Con l'applicazione avviata
    e un provider finto, il ritorno compiuto da un altro browser non dà una sessione a chi ha iniziato
    il flusso, e quello del proprietario la dà. I difetti piantati nel codice sono colti dalle prove.
  - Non eseguiti: su Postgres le corse fra due richieste, l'ordine dei blocchi e `test:e2e:mt:pg`; un
    browser e un provider veri. Le migrazioni iniziali dei due piani cambiano: i database locali si
    ricreano.
  - In modalità bearer chi tenta password dallo stesso indirizzo del proprietario, o da molti
    indirizzi nuovi, ne ritarda l'accesso finché dura; chi chiede codici per posta a nome di un altro
    può chiudere quella via per un po', a difesa della casella.
- [x] **4.3 Registro delle modifiche, hook, cache e log.** Il registro vede ogni cambio di privilegi
  e non conserva segreti; hook e cache rispettano l'ordine dei controlli. Verifica: `npm run
  test:lib` e `npm run test:db` verdi con i casi nuovi.
  - [x] CORE-1: il registro vede i cambi di array e di oggetti JSON, ruoli compresi.
  - [x] CORE-2: la riga di confronto viene solo dai parametri della rotta.
  - [x] CORE-8: le `DELETE` tracciate rispondono correttamente e vengono registrate.
  - [x] CORE-9: gli hook `onError` dei progetti vengono eseguiti.
  - [x] CORE-12: la cache si legge dopo i middleware della rotta.
  - [x] CORE-13: la chiave di cache distingue gli operatori e l'impersonazione.
  - [x] CORE-32: livelli di log corretti, nessuna e-mail nei log, codici interni nascosti al client.
  - [x] DATA-6 (con CORE-7): il registro non conserva hash, token e segreti, nemmeno quelli di una
    riga di un'altra tabella portata dentro un campo.
  - [x] DATA-20: un solo elenco di campi riservati, dichiarato accanto alla colonna, per query,
    registro ed esportazione.
  - 29 dicembre 2026: `test:lib` 876 prove verdi, `test:db` 312 (24 saltate, chiedono
    `DATABASE_URL`), `test:migrations` 22 (19 saltate), `check-all` verde. Gli script della prova
    danno l'esito opposto e tredici difetti piantati nel codice sono tutti colti dalle prove. Non
    eseguito su Postgres: `test:e2e:mt:pg`.
  - Un progetto con un `trackingManager` proprio implementa `sensitiveFields`. Una modifica che non
    risponde con l'oggetto non lascia traccia nel registro, solo un avviso nei log.
- [x] **4.4 Avvio, arresto, pianificazione e configurazione.** Un errore di configurazione ferma
  l'avvio; l'arresto lascia finire il lavoro in corso; un lavoro pianificato gira una volta sola.
  Verifica: `npm run test:lib` e `npm run test:db` verdi con i casi nuovi; arresto con `SIGTERM`
  osservato su un server avviato.
  - [x] CORE-4 (con TOOLS-12): i caricamenti riprendibili funzionano da un browser su un'altra
    origine.
  - [x] CORE-5: `SIGTERM` chiude richieste, lavori e pool prima di uscire.
  - [x] CORE-15: una scrittura fallita del manifesto esce con un codice di errore.
  - [x] CORE-16: regole MFA e di creazione account verificate prima di `listen`.
  - [x] CORE-17: rotte e controller con errori fermano l'avvio con un messaggio unico.
  - [x] CORE-18: un manager con un nome sconosciuto è rifiutato.
  - [x] CORE-19: un lavoro pianificato gira su una sola istanza.
  - [x] CORE-22: tempo massimo per ricevere il corpo di una richiesta.
  - [x] CORE-24: il sottodominio si legge da `req.hostname`; un indirizzo IP non nomina un tenant.
  - [x] CORE-26 (con DATA-23): lavoro interno di ritenzione per accessi, sessioni e flussi, che
    prosegue se un tenant fallisce.
  - [x] CORE-28: `GET /health/ready`.
  - [x] CORE-33: numeri di configurazione letti da una sola funzione, che rifiuta i valori non
    validi.
  - 29 dicembre 2026: `test:lib` 908 prove verdi, `test:db` 313 (24 saltate, chiedono
    `DATABASE_URL`), `test:migrations` 22 (19 saltate), `check-all` verde. Con `SIGTERM` una
    richiesta di tre secondi già partita riceve il suo 200 e il processo esce con 0. Trentaquattro
    difetti piantati nel codice sono tutti colti dalle prove. `volcanic-backend-sample` parte, accetta
    un login e si chiude con questo framework, su un database in memoria. L'esito su Postgres è nella
    4.5.
- [x] **4.5 Tenant ed esportazioni.** Distruzione, esportazione e modifica di un tenant senza
  perdite e senza scorciatoie. Verifica: `npm run test:lib` e `npm run test:db` verdi con i casi
  nuovi; esportazione e ripristino su Postgres 18 in Docker.
  - [x] CORE-6: un tenant in distruzione non accetta scritture durante l'esportazione.
  - [x] CORE-10: `PUT /tenants/:id` modifica solo nome e configurazione.
  - [x] CORE-11: la password del fondatore segue la regola di robustezza.
  - [x] CORE-14: tentativi limitati e registrati sul codice che autorizza la distruzione.
  - [x] CORE-20: esportazioni elencabili e scaricabili dopo una risposta persa.
  - [x] CORE-21: `.env` e `data/` fuori dal contesto di build, immagine senza utente root.
  - [x] CORE-23: slug fino a 56 caratteri.
  - [x] CORE-25: una richiesta restituisce il contenitore del tenant quando finisce, anche se il
    client se ne è andato.
  - [x] CORE-27: `Dockerfile.prod` installa solo ciò che il pacchetto usa.
  - [x] DATA-14: password del database fuori dalla riga di comando.
  - [x] DATA-19: l'esportazione non tocca colonne e valori che contengono il nome dello schema.
  - [x] Esportazione, ripristino, svuotamento delle credenziali e distruzione provati su Postgres 18 in
    Docker, con i test che chiedono `DATABASE_URL`.
  - 29 dicembre 2026: `test:lib` 975 prove verdi, `test:db` 366 (24 saltate, chiedono
    `DATABASE_URL`), `test:migrations` 27 (22 saltate), `check-all` verde. Una distruzione interrotta in
    ogni punto si completa con la successiva, 460 pacchetti danneggiati non lasciano mai un tenant a
    metà, e i 50 difetti piantati nel codice sono tutti colti dalle prove.
  - 30 dicembre 2026, su Postgres 18.6 in Docker: `test:db` 760 prove verdi, `test:migrations` 73 e
    `test:e2e:mt:pg` 126, nessuna saltata per mancanza di server.
  - `pg_dump` e `psql` verificano il certificato del server quando lo fa il pool, quindi anche con
    `sslmode=require`: con un'autorità privata serve `sslrootcert` o `PGSSLROOTCERT`.
  - Un `userManager` o `systemUserManager` proprio implementa `recordMfaCounter` con esito booleano, un
    `tenantManager` proprio `changeTenantStatus`, un provider dei dati proprio `withLock`, `whenIdle` e
    `containerExists`. `TenantLifecycle.destroy` gira dopo la cancellazione del contenitore e può
    ripetersi. Per esportare serve un ruolo del database con `CREATEDB`; senza il client di PostgreSQL
    nell'immagine un tenant non si esporta e non si distrugge.
- [x] **4.6 Query e paginazione.** Una query malformata è un errore di chi chiama, e una lista si
  sfoglia senza saltare righe. Verifica: `npm run test:lib` e `npm run test:db` verdi con i casi
  nuovi.
  - [x] DATA-3: i cicli interni sui tenant leggono tutte le pagine.
  - [x] DATA-4: ordinamento stabile fra le pagine.
  - [x] DATA-8: le query malformate rispondono 400.
  - [x] DATA-15: date e numeri nei soli formati dichiarati.
  - [x] DATA-16: totale disattivabile, tetto allo scorrimento, paginazione a cursore.
  - [x] DATA-22: descrizione e comportamento delle query coincidono.
  - 29 dicembre 2026: `test:lib` 836 prove verdi, `test:db` 293 (24 saltate, chiedono
    `DATABASE_URL`), `test:migrations` 22 (19 saltate), `check-all` verde. Gli script della prova
    danno l'esito opposto: con una pagina da 3 lo spurgo visita 9 contenitori su 9, e 600 righe con
    lo stesso valore di ordinamento escono tutte e 600, una volta sola. Otto difetti piantati nel
    codice, tutti colti dalle prove. L'esito su Postgres è nella 4.5.
  - Un progetto con un `tenantManager` proprio deve implementare `listActiveTenants`.
- [x] **4.7 Pool, migrazioni e connessioni.** Un pool in uso non si chiude, una migrazione mancante
  si vede, nessuna attesa è infinita. Verifica: `npm run test:lib`, `npm run test:db` e `npm run
  test:migrations` verdi con i casi nuovi; pool e lock su Postgres 18 in Docker.
  - [x] DATA-1 (con DATA-2): migrazioni di progetto mancanti segnalate all'avvio, file del framework
    applicati per primi.
  - [x] DATA-5: un pool in uso non si chiude e il numero massimo di pool è rispettato.
  - [x] DATA-9: file di migrazione letti una volta per processo.
  - [x] DATA-10: tempi massimi su connessioni, istruzioni e lock.
  - [x] DATA-13: password del database con caratteri riservati.
  - [x] DATA-17: `npm run db:migrate` funziona.
  - [x] DATA-18: `search_path` riportato al valore iniziale prima del rilascio di una connessione.
  - [x] DATA-21: due migrazioni del piano di controllo insieme si mettono in fila.
  - [x] Pool, limiti, lock e ripristino della connessione provati su Postgres 18 in Docker, con i test
    che chiedono `DATABASE_URL`.
  - 30 dicembre 2026: `test:lib` 1.109 prove verdi, `test:db` 576 (31 saltate, chiedono
    `DATABASE_URL`), `test:migrations` 47 (22 saltate), `check-all` verde. Una connessione tagliata in
    99 modi risponde sempre 503, 7.500 testi SQL generati a caso non nascondono mai un comando di
    transazione né un `search_path`, e i 29 difetti piantati nel codice sono tutti colti dalle prove.
  - 30 dicembre 2026, su Postgres 18.6 in Docker: le stesse suite della 4.5. Le istruzioni che scrivono
    più righe di uno stesso soggetto, nei flussi di accesso e nelle sessioni, passano da una coda per
    soggetto (`managers/alone.ts`), e le pulizie saltano le righe in uso: senza, si aspettano a vicenda e
    il server ne interrompe una (40P01). Sotto carico, senza la coda 46 interruzioni in 40 secondi sui
    flussi e 5 in 30 secondi sulle sessioni; con la coda nessuna. I quattro difetti piantati sono colti
    dalle prove.
  - Un `begin`, `commit` o `rollback` scritto a mano è rifiutato, anche dentro `transaction()`. Lock,
    `listen`, cursori e tabelle temporanee durano quanto una transazione. Con PgBouncer serve
    `ignore_startup_parameters`, o i limiti di tempo a 0. I pacchetti dei tenant esportati prima di
    questa versione vanno esportati di nuovo.
- [x] **4.8 Dipendenze, tipi e pacchetto.** Solo le dipendenze che servono, tipi al posto di `any`
  nei contratti pubblici, un pacchetto senza doppioni. Verifica: `npm run check-all`, `npm audit
  --omit=dev` senza segnalazioni, `npm pack --dry-run`.
  - [x] CORE-29: rimuovere `semver`, `object-sizeof`, `dayjs`, `root-require`, `dotenv`, `glob`,
    `lodash`.
  - [x] CORE-30: `UserRecord`, `TokenRecord` e `NewUser` nei contratti dei manager.
  - [x] PKG-2: dipendenze con vulnerabilità note alla versione corretta.
  - [x] PKG-9: `useUnknownInCatchVariables` e `noImplicitReturns` attivi.
  - [x] PKG-10: una sola copia delle migrazioni e niente sorgenti nel pacchetto.
  - [x] PKG-11: `SECURITY.md`.
  - [x] PKG-12: flussi con `permissions: contents: read`, `--provenance`, versioni esatte.
  - [!] PKG-12: azioni fissate per hash. Bloccata da: l'hash di ogni azione, da leggere su GitHub.
    Restano alla versione major.
  - [x] PKG-13: `@types/node` alla versione del motore richiesto.
  - 30 dicembre 2026: `check-all`, `test:lib` (1.142 test), `test:db` (576), migrazioni (47) e
    budget (2) verdi, 53 test in attesa di un server Postgres; `npm audit --omit=dev` dà 0
    segnalazioni, quello completo 6 moderate, solo in sviluppo. Il pacchetto passa da 1.111 file e
    902 kB a 453 file e 415 kB; i pacchetti di produzione installati da 155 a 146. Installato con
    `npm install` in un progetto vuoto, applica le migrazioni su PGlite, legge il suo `.env`, fa
    entrare l'amministratore e risponde alle rotte.
  - `npm run check:package` rifiuta un pacchetto con sorgenti, mappe, o senza un file che si legge a
    runtime.
  - Il `.env` lo legge Node: righe `NOME=valore`, mai `NOME: valore`. Una lista scritta in uno
    schema che ne estende uno del framework sostituisce la sua, `required` esclusa.
  - Il manifest dice quale campo sta in un solo modulo, creazione o modifica (`form.visibleOn`).
  - `@fastify/otel` resta alla 0.21: la 1.0 chiede OpenTelemetry SDK 3 e un altro avvio delle tracce.
    `toad-scheduler` resta: al suo posto servirebbero un lettore di cron e i timer, scritti qui.
- [x] **4.9 Progetto di esempio (`volcanic-backend-sample`).** L'esempio è il codice da cui parte
  ogni progetto: deve essere sicuro così com'è. Verifica: `npm run check-all` e `npm test` verdi su
  una copia pulita.
  - [x] SAMPLE-3 (con TOOLS-7): rotte di ricerca semantica riservate ai ruoli del progetto.
  - [x] SAMPLE-4: limite di tentativi attivo sulle rotte di accesso.
  - [x] SAMPLE-5: ricerca semantica funzionante per ogni tenant.
  - [x] SAMPLE-6: l'immagine di produzione si costruisce e porta le migrazioni del progetto.
  - [x] SAMPLE-7: `.env` e database locali fuori dall'immagine.
  - [x] SAMPLE-13: un corpo non valido risponde 400.
  - [x] SAMPLE-14: rotte dimostrative riservate e nessun contenuto di file nel log.
  - [x] SAMPLE-15: collegamento MCP preso da `@volcanicminds/tools/mcp`.
  - [x] SAMPLE-21: `.env.example`, istruzioni complete e test eseguibili su una copia pulita.
  - [x] PKG-5: dipendenze con vulnerabilità note aggiornate o rimosse.
  - [x] Le due immagini costruite con Docker, e `npm test` con `DATABASE_URL` su Postgres 18 con
    pgvector.
  - 30 dicembre 2026: su un clone nuovo, `npm ci`, `npm run check-all` e `npm test` verdi, 47 test in
    tre suite (un tenant, due tenant, ricerca) su Postgres nel processo; senza `.env` e senza server.
    `npm audit --omit=dev` dà 0 segnalazioni, quello completo 7 moderate, solo in sviluppo. La cartella
    che entra nell'immagine, copiata a mano, applica le migrazioni del framework e del progetto e
    risponde. Nel framework 1.143 test di `test:lib`, 576 di `test:db`, 47 di migrazioni verdi, 53 in
    attesa di un server.
  - 30 dicembre 2026, con Docker: le due immagini si costruiscono dagli archivi di `npm pack`. Quella di
    produzione gira come utente `node`, applica le migrazioni, risponde 200 a `/health/ready` e si
    chiude con codice 0 allo stop; quella di sviluppo è stata costruita, non avviata. Su Postgres 18.6
    con pgvector i 47 test dell'esempio sono verdi.
  - Un avviso alla partenza nomina le rotte con `rateLimit` quando il plugin è spento: senza, il
    limite non lo applica nessuno.
  - Le mail di conferma e di nuova password le manda l'applicazione, dagli hook `global.postAuth` e
    `global.postForgotPassword`: la risposta non le aspetta, e una mail che fallisce resta nel log.
  - 30 dicembre 2026: il link per la nuova password va all'indirizzo registrato sull'account, mai a
    quello scritto nella richiesta, e il framework risponde 400 a un'email non valida anche con uno
    `username` accanto. Prova: un indirizzo con il segno Kelvin al posto della `k`; 1.145 test di
    `test:lib`, 579 di `test:db` e 48 dell'esempio verdi.
  - Lo schema del control plane, se non è `public`, va creato prima del primo avvio: le migrazioni
    creano quello dei tenant, non questo.

- [x] **4.10 Un'uscita vale subito.** Il token di accesso di una sessione chiusa o scaduta non apre
  più niente dalla richiesta seguente, chiunque ne abbia una copia. Verifica: con il token copiato
  prima dell'uscita, una rotta riservata risponde 401 `SESSION_ENDED`, una pubblica risponde come a un
  anonimo e gli altri dispositivi restano collegati.
  - Il controllo legge la riga della sessione per `sid` a ogni richiesta e non la scrive
    (`docs/AUTHORIZATION_V5.md` §9.4). Costa una query in più per richiesta di una persona, preparata:
    226 µs su PGlite contro 297 senza prepararla.
  - 30 dicembre 2026: test in `test/db/passwordSessions.spec.ts`, `test/db/sessions.spec.ts` e, su un
    server vero con Postgres 18, `test/e2e-mt-pg/renewal.e2e.spec.ts`. Tolto il controllo, tre test
    falliscono.
- [x] **4.11 Un estraneo non annulla i link già spediti.** Chi conosce un indirizzo può chiedere altri
  link, ma quelli già spediti restano validi fino alla loro scadenza. Verifica: dopo più richieste di
  un estraneo, il primo link reimposta la password.
  - Un account ha al massimo cinque link validi per tipo, uno al minuto; il primo usato chiude gli
    altri. Vale per la nuova password e per la conferma dell'indirizzo. Un amministratore ne ottiene
    sempre uno, al posto del più vecchio.
  - 30 dicembre 2026: su Postgres 18.6 verdi 769 test di `test:db` (1 in attesa), 1.145 di `test:lib`,
    73 di migrazioni, 4 sul numero di query e 126 a più tenant; 48 dell'esempio. Con un solo link per
    volta, tre test falliscono.
  - 30 dicembre 2026, due difetti della stessa modifica corretti: il token di conferma in chiaro di un
    account creato finiva nel registro delle modifiche, se il progetto traccia `POST /users`; un link
    chiesto mentre l'indirizzo cambiava restava valido per chi riceveva la posta al vecchio. Un test
    per ciascuno, che fallisce senza la correzione.
