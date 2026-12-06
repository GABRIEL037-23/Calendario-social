# Piano Post

Calendario verticale per organizzare i post social del team. Oggi è la prima riga e i giorni successivi seguono sotto.

| Giorno | Da editare | Reference | Finito | Commenti e note |
|---|---|---|---|---|

Le cartelle vengono create solo quando servono (la sottocartella di una colonna alla prima aggiunta di un file, `meta.json` alla prima nota). Struttura sulla cartella condivisa:

```
Cartella condivisa/
└── 2026-11-27/
    ├── 1 - Da editare/
    ├── 2 - Reference/
    ├── 3 - Finito/
    └── meta.json        (note + piattaforma, caption, stato)
```

Se nel giorno esiste solo il vecchio `commenti.json`, viene letto normalmente; alla prima modifica l'app crea `meta.json` e lascia `commenti.json` intatto.

Tutti i dati (video e commenti) stanno su Drive: chiunque nel team acceda con il proprio account Google vede le stesse cose. I dati vengono ricaricati ogni 2 minuti oppure con il pulsante **Aggiorna**.

---

## Configurazione (una sola volta, circa 10 minuti)

### 1. Crea il progetto Google Cloud
1. Vai su <https://console.cloud.google.com/> e crea un nuovo progetto, ad esempio "Piano Post".
2. Apri **API e servizi → Libreria**, cerca **Google Drive API** e premi **Abilita**.

### 2. Configura la schermata di consenso OAuth
1. Apri **API e servizi → Schermata consenso OAuth** (oppure **Google Auth Platform**).
2. Tipo utente: **Esterno**. Inserisci il nome dell'app e la tua email.
3. Nella sezione **Utenti di test** (Pubblico / Audience) aggiungi l'indirizzo Gmail **di ogni membro del team**. Chi non è in questa lista non può accedere.

### 3. Crea l'ID client
1. Apri **API e servizi → Credenziali → Crea credenziali → ID client OAuth**.
2. Tipo di applicazione: **Applicazione web**.
3. In **Origini JavaScript autorizzate** aggiungi `http://localhost:8080`.
4. Copia l'**ID client** (finisce con `.apps.googleusercontent.com`).

### 4. Prepara la cartella condivisa su Drive
1. Crea una cartella su Google Drive, ad esempio "Post Social".
2. Condividila con il team come **Editor**.
3. Apri la cartella e copia l'ID dall'indirizzo: `https://drive.google.com/drive/folders/`**`QUESTO_È_L_ID`**

### 5. Compila `config.js`
Inserisci `CLIENT_ID` e `ROOT_FOLDER_ID`. Per quest'ultimo puoi incollare l'ID della cartella oppure il suo URL completo di Google Drive.

### 6. Avvia
Fai doppio clic su **`avvia.bat`**. Il browser si apre su `http://localhost:8080`. Premi **Accedi con Google**.

> Al primo accesso Google mostra l'avviso "App non verificata": è normale per un'app privata in modalità test. Clicca **Avanzate → Vai a Piano Post**.

---

## Uso
- **Aggiungere video**: trascina i file nella cella oppure premi **+ Aggiungi file**. Una barra mostra l'avanzamento del caricamento.
- **Aprire un video**: clicca sul nome per aprirlo in Google Drive.
- **Eliminare un video**: premi ✕. Il file finisce nel cestino di Drive e si può recuperare.
- **Note**: scrivi nella colonna dei commenti e premi Invio. Usa Maiusc+Invio per andare a capo. Puoi eliminare solo le tue note.
- **📁 Apri cartella**: apre la cartella del giorno su Drive.
- **Mostra altri giorni**: in fondo alla pagina, aggiunge altri 30 giorni.

## Uso da parte del team
Ogni collega può usare l'app in due modi:
- copia questa cartella sul proprio PC e avvia `avvia.bat` (deve avere Python installato);
- oppure pubblichi l'app online (GitHub Pages, Netlify…) e aggiungi quell'indirizzo alle **Origini JavaScript autorizzate** del passo 3.

## Pubblicazione per il team (HTTPS)
Serve per usare l'app dai telefoni e installarla.

1. L'app è pubblicata con **GitHub Pages**: nelle impostazioni del repository, **Settings → Pages → Source** deve essere **GitHub Actions**. Ogni push su `main` aggiorna il sito (`.github/workflows/pages.yml` pubblica solo i file dell'app).
2. In Google Cloud, aggiungi `https://gabriel037-23.github.io` alle **Origini JavaScript autorizzate** (senza percorso né `/` finale).
3. Aggiungi ogni collega agli **Utenti di test** e condividi la cartella Drive con il ruolo **Editor**.

In modalità "Test" Google fa scadere l'autorizzazione dopo 7 giorni: va riconfermata. La sessione dura circa un'ora; alla scadenza compare **Riconnetti**.

## Accesso e sessione
- Il token Google (validità circa 1 ora) e l'email restano salvati **su ogni dispositivo**: riaprendo l'app entri senza rifare l'accesso.
- Negli ultimi 5 minuti l'app prova a rinnovarlo da sola. Se il browser lo impedisce, alla scadenza compare **Riconnetti** (o **Continua come …** all'apertura): un tocco e si rientra.
- **Esci** cancella la sessione dal dispositivo e revoca il token, quindi serve a cambiare account; al prossimo accesso Google chiede di nuovo il consenso.
- Su un dispositivo condiviso usa sempre **Esci**.

## Installazione come app
- **PC (Chrome, Edge)** e **Android (Chrome)**: pulsante **⤓ Installa**, oppure la voce "Installa app" nel menu del browser.
- **iPhone e iPad**: apri l'indirizzo in Safari, tocca **Condividi → Aggiungi alla schermata Home**.

Durante i caricamenti dal telefono tieni l'app aperta in primo piano.

## Provare sul telefono senza pubblicare
L'accesso Google non funziona dall'indirizzo di rete locale (`http://192.168.…`). Su Android puoi collegare il telefono via USB, aprire `chrome://inspect` sul PC, attivare **Port forwarding** per `8080 → localhost:8080` e visitare `http://localhost:8080` sul telefono. Per iPhone serve l'indirizzo HTTPS.

## File del progetto
| File | Contenuto |
|---|---|
| `index.html` | struttura della pagina |
| `style.css` | grafica (con tema scuro automatico) |
| `app.js` | logica: accesso Google, calendario, upload, drag & drop, anteprima, note e metadati |
| `config.js` | le tue impostazioni |
| `avvia.bat` | avvia il server locale |
| `manifest.json`, `sw.js`, `icons/` | installazione come app (PWA) |
