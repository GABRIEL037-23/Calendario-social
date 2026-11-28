// =====================================================================
//  CONFIGURAZIONE — compila questi valori (vedi README.md, passo per passo)
// =====================================================================
window.APP_CONFIG = {
  // ID client OAuth creato su Google Cloud Console (tipo "Applicazione web").
  // Esempio: '1234567890-abcdefg.apps.googleusercontent.com'
  CLIENT_ID: 'INSERISCI_QUI_IL_CLIENT_ID.apps.googleusercontent.com',

  // ID della cartella condivisa su Google Drive dove verranno create le
  // cartelle dei giorni. Lo trovi nell'URL della cartella:
  // https://drive.google.com/drive/folders/QUESTO_E_L_ID
  ROOT_FOLDER_ID: 'INSERISCI_QUI_L_ID_DELLA_CARTELLA',

  // Quanti giorni mostrare all'apertura (a partire da oggi).
  DAYS_TO_SHOW: 30,

  // Ogni quanti secondi ricaricare i dati da Drive per vedere le modifiche
  // dei colleghi (0 = mai, solo con il pulsante "Aggiorna").
  AUTO_REFRESH_SECONDS: 120,
};
