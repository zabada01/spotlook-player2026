/**
 * Spotlook Player — Boucle de diffusion principale
 *
 * Flux :
 *  1. Initialise le cache local
 *  2. Synchronise le planning depuis l'API (ou charge le cache si hors-ligne)
 *  3. Télécharge les médias manquants
 *  4. Diffuse les items en boucle selon leur durée
 *  5. Écoute les notifications WS pour déclencher une re-sync immédiate
 *  6. Envoie un heartbeat toutes les 60s
 *  7. Se met à jour depuis GitHub au démarrage et chaque nuit (miseajour.js)
 */

require('dotenv').config();
const cache   = require('./cache');
const sync    = require('./sync');
const display = require('./display');
const ws      = require('./ws');
const logger  = require('./logger');
const config  = require('./config');
const miseajour = require('./miseajour');
const { spawn } = require('child_process');

const INTERVALLE_HEARTBEAT_MS = 60_000;
const INTERVALLE_SYNC_MS      = 5 * 60_000;
const DELAI_ATTENTE_MS        = 30_000;

let itemsActifs      = [];
let enVeilleActuel   = false;
let indexActuel      = 0;
let timerItem        = null;
let syncEnCours      = false;
let contenuActuel    = null;
let serveurJoignable = true;
let timerRetry       = null;
// Empreinte du dernier planning reçu : la boucle de diffusion n'est relancée que
// s'il a changé (sinon la vidéo en cours était coupée à chaque synchronisation).
let empreintePlanning = null;
// Contenu de panne du groupe (portail > groupe > Panne), gardé en cache sans limite de temps
let panneActuelle    = null;

async function demarrer() {
  logger.info(`=== Spotlook Player ${config.playerVersion} démarré ===`);

  // Nouvelle version sur GitHub : installée avant de lancer l'affichage, puis relance
  const maj = await miseajour.verifier('démarrage');
  if (maj) return appliquerMiseAJour(maj);

  cache.initialiser();
  // Contenu de panne connu : affiché dès le démarrage si le serveur ne répond pas
  panneActuelle = cache.chargerPanne();
  display.definirContenuPanne(panneActuelle);
  display.initialiser();

  await synchroniser();

  ws.connecter(async () => {
    logger.info('Mise à jour WS reçue — re-synchronisation…');
    await synchroniser();
    relancerBoucle();
    // Heartbeat immédiat : le témoin "Contenus" du portail reflète tout de
    // suite le nouveau planning (téléchargements lancés par synchroniser()).
    await envoyerHeartbeat();
  }, { redemarrer: redemarrerPC });

  setInterval(envoyerHeartbeat, INTERVALLE_HEARTBEAT_MS);

  setInterval(async () => {
    if (syncEnCours) return;
    if (await synchroniser()) {
      logger.info('Planning modifié — reprise de la diffusion au début');
      relancerBoucle();
    }
  }, INTERVALLE_SYNC_MS);

  miseajour.planifierNuit(appliquerMiseAJour);

  relancerBoucle();
}

// Nouvelle version installée : le player s'arrête et demarrer-boucle.bat le relance
// 5 s plus tard sur la nouvelle version. Si les fichiers de lancement ont changé
// (boucle, raccourci Ctrl + Maj + Q), le PC redémarre pour les remettre en service.
function appliquerMiseAJour({ redemarrerPC: pcARedemarrer }) {
  if (pcARedemarrer) {
    logger.warn('Mise à jour : fichiers de lancement modifiés — redémarrage du PC');
    redemarrerPC();
    // Windows redémarre dans 10 s ; si le redémarrage échoue, relance du player quand même
    setTimeout(arreter, 30_000);
    return;
  }
  logger.info('Mise à jour : relance du player sur la nouvelle version…');
  arreter();
}

// Synchronise le planning ; renvoie vrai s'il a changé depuis la dernière fois.
async function synchroniser() {
  if (syncEnCours) return false;
  syncEnCours = true;
  try {
    let data;
    let duServeur = false;
    try {
      data = await sync.obtenirSchedule();
      duServeur = true;

      if (!serveurJoignable) {
        logger.info('Serveur à nouveau joignable — reprise normale');
        serveurJoignable = true;
        arreterRetry();
      }
    } catch (err) {
      logger.warn(`Serveur inaccessible : ${err.message}`);

      if (cache.scheduleValide()) {
        logger.info('Mode hors-ligne — utilisation du cache local');
        data = cache.chargerSchedule();
      } else {
        if (serveurJoignable) {
          logger.warn('Aucun cache valide — affichage page de panne');
          serveurJoignable = false;
          display.afficherPanne();
        }
        demarrerRetry();
        itemsActifs = [];
        enVeilleActuel = false;
        return noterPlanning();
      }
    }

    itemsActifs = data?.items || [];
    enVeilleActuel = data?.enVeille || false;
    // Hors ligne (planning en cache), on garde le contenu de panne déjà connu
    if (duServeur) noterPanne(data?.panne ?? null);
    // En arrière-plan : ne bloque pas les synchronisations suivantes (planning,
    // heures de veille) pendant le téléchargement d'une grosse vidéo.
    if (itemsActifs.length > 0 || panneActuelle) sync.lancerTelechargements(itemsActifs, panneActuelle);
    return noterPlanning();
  } catch (err) {
    logger.error(`Erreur synchronisation : ${err.message}`);
    return false;
  } finally {
    syncEnCours = false;
  }
}

// Nouveau contenu de panne reçu du serveur : mémorisé (cache) et transmis à l'affichage.
function noterPanne(panne) {
  const avant = JSON.stringify(panneActuelle);
  if (JSON.stringify(panne) === avant) return;
  panneActuelle = panne;
  try { cache.sauvegarderPanne(panne); } catch (err) { logger.error(`Contenu de panne non mémorisé : ${err.message}`); }
  display.definirContenuPanne(panne);
  logger.info(panne ? `Contenu de panne du groupe : ${panne.nom || panne.filename}` : 'Pas de contenu de panne pour ce groupe (page par défaut)');
}

// Compare le planning courant au précédent (contenus, durées, ordre, veille).
function noterPlanning() {
  const empreinte = JSON.stringify({ items: itemsActifs, enVeille: enVeilleActuel });
  const change = empreinte !== empreintePlanning;
  empreintePlanning = empreinte;
  return change;
}

// Redémarrage du PC demandé depuis le portail (Écrans > Redémarrer). Windows
// uniquement : "shutdown /r" ne demande pas de droits administrateur pour
// l'utilisateur connecté. Au redémarrage, la tâche planifiée relance le player
// (ouverture de session automatique requise, cf. install-windows.ps1).
let redemarrageEnCours = false;

function redemarrerPC() {
  if (redemarrageEnCours) return;
  if (config.plateforme !== 'windows') {
    logger.warn(`Redémarrage à distance non pris en charge sur cette plateforme (${config.plateforme}) — ignoré`);
    return;
  }
  redemarrageEnCours = true;
  logger.warn('Redémarrage du PC dans 10 secondes…');
  const proc = spawn('shutdown', ['/r', '/t', '10', '/f', '/c', 'Redémarrage demandé depuis le portail Spotlook'], {
    stdio: 'ignore', windowsHide: true,
  });
  proc.on('error', (err) => {
    redemarrageEnCours = false;
    logger.error(`Échec du redémarrage : ${err.message}`);
  });
  proc.on('exit', (code) => {
    if (code !== 0) {
      redemarrageEnCours = false;
      logger.error(`Échec du redémarrage : shutdown a retourné le code ${code}`);
    }
  });
}

function demarrerRetry() {
  if (timerRetry) return;
  logger.info(`Reconnexion automatique toutes les ${config.reconnectIntervalMs / 1000}s`);
  timerRetry = setInterval(async () => {
    logger.info('Tentative de reconnexion au serveur…');
    if (await synchroniser() && serveurJoignable) relancerBoucle();
  }, config.reconnectIntervalMs);
}

function arreterRetry() {
  if (timerRetry) {
    clearInterval(timerRetry);
    timerRetry = null;
  }
}

function relancerBoucle() {
  if (timerItem) clearTimeout(timerItem);
  indexActuel = 0;
  diffuserProchain();
}

function diffuserProchain() {
  if (enVeilleActuel) {
    display.afficherVeille();
    contenuActuel = null;
    timerItem = setTimeout(diffuserProchain, DELAI_ATTENTE_MS);
    return;
  }

  // Seuls les médias entièrement téléchargés sont diffusés ; ceux en cours de
  // téléchargement s'ajoutent à la rotation dès qu'ils sont prêts.
  const diffusables = itemsActifs.filter(sync.estDiffusable);
  if (!diffusables.length) {
    if (itemsActifs.length) logger.debug('Médias du planning en cours de téléchargement — écran d\'attente');
    display.afficherEcranAttente();
    timerItem = setTimeout(diffuserProchain, DELAI_ATTENTE_MS);
    return;
  }

  const item = diffusables[indexActuel % diffusables.length];
  contenuActuel = { scheduleId: item.scheduleId, mediaId: item.media?.id };

  logger.info(`Diffusion : ${item.media?.filename} — durée ${item.dureeS}s`);

  try { display.afficherMedia(item); }
  catch (err) { logger.error(`Erreur affichage : ${err.message}`); }

  indexActuel = (indexActuel + 1) % diffusables.length;
  timerItem = setTimeout(diffuserProchain, item.dureeS * 1000);
}

async function envoyerHeartbeat() {
  await sync.envoyerHeartbeat('online', contenuActuel, sync.etatContenus(itemsActifs, panneActuelle));
}

process.on('SIGINT',  arreter);
process.on('SIGTERM', arreter);

function arreter() {
  logger.info('Arrêt du player…');
  if (timerItem) clearTimeout(timerItem);
  ws.deconnecter();
  display.tuerProcessusActuel();
  sync.envoyerHeartbeat('offline').finally(() => process.exit(0));
}

demarrer().catch((err) => {
  logger.error(`Erreur fatale : ${err.message}`);
  process.exit(1);
});
