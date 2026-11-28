# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
Un team di al massimo 10 persone che prepara i post social. Ognuno accede con il proprio account Google (modalità test OAuth, utenti di test aggiunti a mano). Lavorano su video e scene, li editano e decidono quando pubblicarli.

## Product Purpose
Piano Post è un planner verticale: ogni riga è un giorno e mostra a che punto è il post di quel giorno. Serve a due cose:
1. Salvare i file nelle cartelle giuste su Google Drive (Da editare, Reference, Finito), così video e scene del team sono raccolti in un posto solo e senza perdite.
2. Gestire il momento di pubblicazione: capire cosa è pronto, cosa manca e quando va postato.

Successo: una UI lineare e di facile comprensione, in cui chiunque nel team capisce lo stato di ogni giorno senza spiegazioni.

## Positioning
Non è un foglio condiviso o una cartella Drive: è un calendario che ha la struttura delle cartelle Drive dentro. Aggiungere un file a un giorno crea e riempie in automatico la cartella giusta.

## Operating Context
- Dati e file stanno solo su Google Drive, nella cartella condivisa del team: una cartella per giorno (`AAAA-MM-GG`) con le sottocartelle `1 - Da editare`, `2 - Reference`, `3 - Finito` e `commenti.json`.
- Accesso con Google (OAuth); nessun backend proprio.
- Si avvia in locale con `avvia.bat` (server Python su `localhost:8080`) oppure da hosting statico.
- I dati si ricaricano ogni 120 secondi o col pulsante Aggiorna.

## Capabilities and Constraints
- Colonne: Giorno, Da editare, Reference, Finito, Commenti e note.
- Caricamento file con trascinamento o pulsante, con barra di avanzamento; eliminazione verso il cestino di Drive; note per giorno (si cancellano solo le proprie); apertura della cartella del giorno; "Mostra altri giorni" (+30).
- Stack esistente: HTML, CSS e JS statici, senza framework né build (da `index.html`, `style.css`, `app.js`, `config.js`).
- Interfaccia in italiano.
- Non deciso: se serve uno stato di pubblicazione per giorno (es. data/ora di post, piattaforma, "postato") oltre alle tre cartelle. Va confermato con l'utente prima di aggiungerlo.

## Brand Commitments
Nome: Piano Post. Nessun altro vincolo di identità confermato.

## Evidence on Hand
Solo l'app esistente e il `README.md`. Nessun testimonial, caso d'uso o dato di utilizzo: non inventarne.

## Product Principles
- Lo stato di un giorno si capisce con un'occhiata.
- Salvare un file nel posto giusto deve costare un gesto solo.
- Poche persone, un solo flusso: niente complessità da strumento enterprise.
- Il team si fida dei dati perché stanno su Drive, dove già li cercherebbe.

## Accessibility & Inclusion
Nessun requisito specifico confermato. Lo schema colori chiaro/scuro automatico già presente non è stato indicato come obbligatorio.
