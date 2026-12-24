const { spawn, spawnSync, execFileSync } = require('child_process');
const http   = require('http');
const https  = require('https');
const path   = require('path');
const fs     = require('fs');
const os     = require('os');
const WebSocket = require('ws');
const config = require('./config');
const cache  = require('./cache');
const logger = require('./logger');

// ── Cycle de vie des processus ──────────────────────────────────────────
// Chromium reste ouvert en continu (une seule fenêtre kiosque) et on navigue
// dedans via CDP (Chrome DevTools Protocol) au lieu de le relancer à chaque
// média — ça évite le clignotement/saut de fenêtre entre deux contenus non-vidéo.
// VLC, lui, reste ponctuel : lancé par vidéo, il s'affiche par-dessus
// (--always-on-top) sans jamais toucher à Chromium en dessous.
//
// Exception : quand Node tourne dans WSL et pilote un Chrome Windows (VLC/Chromium
// en .exe), Chrome refuse d'exposer son port de debug ailleurs qu'en 127.0.0.1 —
// injoignable depuis WSL. Dans ce seul cas on retombe sur l'ancien comportement
// (relance à chaque média) : pas de régression fonctionnelle, juste un peu de
// clignotement propre à ce montage de test, absent sur les vraies cibles (RPi,
// Windows natif) où CDP fonctionne normalement.

let descripteurChromium = null;
let descripteurVlc      = null;
// Dernière URL affichée dans Chromium (null si inconnue, ex. après une relance) —
// permet de ne pas recharger inutilement la page d'attente toutes les 30s.
let urlChromiumAffichee = null;
// Dernière URL demandée à Chromium : rouverte directement si Chromium doit être
// relancé (plantage, surveillance, relance de nuit), au lieu de la page de démarrage.
let derniereUrlDemandee = null;
// Heure du lancement de Chromium (relance de nuit si ouvert depuis longtemps)
let debutChromium  = 0;
// Vrai pendant qu'une vidéo VLC est affichée par-dessus Chromium
let videoEnCours   = false;
// Vidéo affichée et lue en boucle (contenu de panne) : pas de relance toutes les 30 s
let videoEnBoucle  = null;
// Contenu de panne du groupe ({ id, type, filename, nom }) ou null : page panne.htm
let contenuPanne   = null;
// Contenu de panne précédent, encore affiché pendant le téléchargement du nouveau
let panneDeSecours = null;
let cdpWs          = null;
let cdpCibleId     = null;
let cdpProchainId  = 1;
const cdpEnAttente = new Map(); // id -> { resolve, reject }

// Profil Chromium dédié au player — isole le player du navigateur normal de
// l'utilisateur et garantit que --kiosk s'applique (pas de réutilisation de profil)
const CHROME_PROFILE_DIR = path.join(__dirname, 'chrome-profile');

const ARGS_CHROMIUM_BASE = [
  '--noerrdialogs',
  '--disable-infobars',
  '--disable-session-crashed-bubble',
  '--disable-features=TranslateUI',
  '--kiosk',
  '--start-fullscreen',
  '--always-on-top',
  '--hide-scrollbars',
  // Profil dédié neuf à la première installation : sans ces options, Chrome
  // affiche ses écrans de premier démarrage (bienvenue, navigateur par défaut,
  // choix du moteur de recherche imposé en Europe) dans une fenêtre normale,
  // qui ignore le mode kiosque.
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-search-engine-choice-screen',
];

const ARGS_VLC_BASE = [
  '--intf=dummy',       // pas d'interface Qt du tout — supprime le flash de menu/barre d'outils au lancement
  '--no-video-deco',    // pas de bordure/barre de titre sur la fenêtre vidéo
  '--fullscreen',
  '--video-on-top',
  '--no-osd',
  '--no-video-title-show',
  '--no-repeat',
  '--play-and-exit',
];

// Windows : sans --no-crashdump, VLC qui a planté une fois affiche à CHAQUE lancement
// suivant la fenêtre « VLC crash reporting » (rapport resté dans
// %APPDATA%\vlc\crashdump) et ne lit plus rien. Vérifié avec VLC 3.0.21.
// Option propre à vlc.exe sous Windows : VLC Linux la refuserait et ne démarrerait pas.
function argsVlcPlateforme() {
  return estVlcWindows() ? ['--no-crashdump', ...ARGS_VLC_BASE] : ARGS_VLC_BASE;
}

function estVlcWindows() {
  return estExecutableWindows(config.vlcPath) || config.plateforme === 'windows';
}

// Supprime les rapports de plantage de VLC (en plus de --no-crashdump, au cas où
// une version de VLC ne connaîtrait pas l'option).
function viderCrashdumpVlc() {
  if (!process.env.APPDATA) return; // Windows natif uniquement
  const dossier = path.join(process.env.APPDATA, 'vlc', 'crashdump');
  try {
    for (const f of fs.readdirSync(dossier)) fs.rmSync(path.join(dossier, f), { force: true, recursive: true });
  } catch { /* dossier absent */ }
}

// ── Traduction de chemins WSL → Windows ─────────────────────────────────
// Cas particulier : Node tourne dans WSL mais pointe vers un binaire Windows
// (chemin en .exe) — ni VLC ni Chromium ne comprennent les chemins Linux.

function estExecutableWindows(chemin) {
  return chemin.toLowerCase().endsWith('.exe');
}

// Vrai uniquement dans le cas particulier décrit plus haut : Node dans WSL pilotant
// un Chromium Windows — nécessite le mode de repli (relance) pour l'affichage.
function estWslVersChromiumWindows() {
  return os.platform() === 'linux' && estExecutableWindows(config.chromiumPath);
}

// Sous WSL, spawn() d'un binaire Windows via l'interop ne renvoie que le PID du
// wrapper /init côté Linux — inutilisable pour un kill ultérieur (taskkill.exe attend
// un vrai PID Windows). On passe alors par PowerShell (Start-Process -PassThru) pour
// récupérer ce vrai PID.
function lancerViaPowershell(chemin, args) {
  const cheminWindows = traduireCheminWindows(chemin) || chemin;
  const argsFormat = args.map((a) => `'${String(a).replace(/'/g, "''")}'`).join(',');
  const script = `$p = Start-Process -FilePath '${cheminWindows.replace(/'/g, "''")}' -ArgumentList @(${argsFormat}) -PassThru; Write-Output $p.Id`;
  const sortie = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]).toString().trim();
  const pid = parseInt(sortie, 10);
  if (!Number.isFinite(pid)) throw new Error(`PID Windows introuvable (sortie : "${sortie}")`);
  return pid;
}

function tuerPidWindows(pid) {
  if (!pid) return;
  try { spawnSync('taskkill.exe', ['/F', '/PID', String(pid), '/T'], { stdio: 'ignore' }); } catch { /* ignore */ }
}

// Lance `chemin` avec `args` et retourne un descripteur { pid, tuer() } uniforme, quel
// que soit le mode de lancement sous-jacent (spawn direct, ou PowerShell pour le cas
// WSL → binaire Windows, seul moyen d'obtenir un PID exploitable pour le kill).
function lancerExecutable(chemin, args, { onExit } = {}) {
  if (os.platform() === 'linux' && estExecutableWindows(chemin)) {
    try {
      const pid = lancerViaPowershell(chemin, args);
      return { pid, tuer: () => tuerPidWindows(pid) };
    } catch (err) {
      logger.warn(`Erreur lancement (PowerShell) ${chemin} : ${err.message}`);
      return { pid: null, tuer: () => {} };
    }
  }

  const proc = spawn(chemin, args, { stdio: 'ignore', detached: false });
  proc.on('error', (err) => logger.warn(`Erreur processus ${chemin} : ${err.message}`));
  if (onExit) proc.on('exit', onExit);

  const utiliserTaskkill = estExecutableWindows(chemin) || config.plateforme === 'windows';
  return {
    pid: proc.pid,
    tuer: () => {
      try {
        if (utiliserTaskkill && proc.pid) spawnSync('taskkill.exe', ['/F', '/PID', String(proc.pid), '/T'], { stdio: 'ignore' });
        else proc.kill('SIGKILL');
      } catch { /* ignore */ }
    },
  };
}

function traduireCheminWindows(cheminWsl) {
  try {
    return execFileSync('wslpath', ['-w', cheminWsl]).toString().trim();
  } catch {
    return null; // pas dans WSL / wslpath indisponible
  }
}

function cheminPourVlc(fichier) {
  if (!estExecutableWindows(config.vlcPath)) return fichier;
  return traduireCheminWindows(fichier) || fichier;
}

// Construit une URL file:// utilisable par le navigateur ciblé, en tenant compte du
// format Windows/UNC (file:///C:/... ou file://serveur/partage/...) si nécessaire.
function urlFichierPourChromium(fichier) {
  if (!estExecutableWindows(config.chromiumPath)) return `file://${fichier}`;

  const cheminWindows = traduireCheminWindows(fichier);
  if (!cheminWindows) return `file://${fichier}`;

  const barres = cheminWindows.replace(/\\/g, '/');
  return barres.startsWith('//') ? `file:${barres}` : `file:///${barres}`;
}

// Chrome tournant côté Windows refuse un --user-data-dir en chemin Linux (ou UNC) — il
// lui faut un vrai chemin Windows local, sous peine de retomber sur le profil par défaut
// de l'utilisateur.
let dossierProfilChromiumCache = null;
function dossierProfilChromium() {
  if (dossierProfilChromiumCache) return dossierProfilChromiumCache;

  if (!estExecutableWindows(config.chromiumPath)) {
    dossierProfilChromiumCache = CHROME_PROFILE_DIR;
    return dossierProfilChromiumCache;
  }

  try {
    const tempWindows = execFileSync('cmd.exe', ['/c', 'echo %TEMP%']).toString().trim();
    dossierProfilChromiumCache = `${tempWindows}\\spotlook-chrome-profile`;
  } catch {
    logger.warn('Impossible de résoudre un répertoire de profil Windows pour Chromium — repli sur le chemin local');
    dossierProfilChromiumCache = CHROME_PROFILE_DIR;
  }
  return dossierProfilChromiumCache;
}

// ── VLC (ponctuel, par vidéo) ────────────────────────────────────────────

function tuerVlc() {
  descripteurVlc?.tuer();
  descripteurVlc = null;
  videoEnCours = false;
  videoEnBoucle = null;

  // Balayage large en plus du kill cible : si VLC a crashe, sa fenetre "crash
  // reporting" (un process a part, jamais suivi par descripteurVlc) resterait
  // sinon ouverte indefiniment et s'empilerait a chaque relance suivante.
  // Sans risque sur une machine kiosque dediee (pas d'autre VLC legitime).
  if (estExecutableWindows(config.vlcPath) || config.plateforme === 'windows') {
    try { spawnSync('taskkill.exe', ['/F', '/IM', 'vlc.exe', '/T'], { stdio: 'ignore' }); } catch { /* ignore */ }
  } else {
    try { spawnSync('pkill', ['-9', '-f', 'vlc'], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

// boucle : vidéo relue sans fin (contenu de panne), au lieu de s'arrêter à la fin.
function afficherVideo(filename, { boucle = false } = {}) {
  tuerVlc();
  viderCrashdumpVlc();
  const fichier = cheminPourVlc(cache.cheminMedia(filename));
  const options = boucle
    ? [...argsVlcPlateforme().filter((a) => a !== '--no-repeat' && a !== '--play-and-exit'), '--loop']
    : argsVlcPlateforme();
  const argsVlc = [...options, fichier];
  videoEnCours = true;

  logger.debug(`Lancement : ${config.vlcPath} ${argsVlc.join(' ')}`);
  if (!boucle) {
    descripteurVlc = lancerExecutable(config.vlcPath, argsVlc);
    return;
  }
  videoEnBoucle = filename;
  // VLC fermé tout seul (plantage) : la boucle de diffusion le relancera au tour suivant
  const descripteur = lancerExecutable(config.vlcPath, argsVlc, {
    onExit: () => {
      if (descripteurVlc !== descripteur) return;
      descripteurVlc = null;
      videoEnCours = false;
      videoEnBoucle = null;
    },
  });
  descripteurVlc = descripteur;
}

// ── Chromium — mode A : fenêtre persistante pilotée via CDP ─────────────
// (RPi natif, Windows natif — CDP joignable en 127.0.0.1 sans restriction)

// about:blank se comporte parfois différemment des vraies pages sous --kiosk
// (fenêtre pas toujours passée en plein écran) — on démarre donc sur une page
// HTML locale plutôt que sur la page interne de Chromium.
function pageDemarrage() {
  const tmpFile = path.join(os.tmpdir(), 'spotlook-demarrage.html');
  fs.writeFileSync(tmpFile, '<!DOCTYPE html><html><body style="background:#1e293b;margin:0"></body></html>', 'utf8');
  return urlFichierPourChromium(tmpFile);
}

function lancerChromiumPersistant() {
  // Après une relance, on rouvre directement le dernier contenu (sinon la page de
  // démarrage resterait affichée jusqu'au média suivant).
  const urlDepart = derniereUrlDemandee || pageDemarrage();
  const args = [
    ...ARGS_CHROMIUM_BASE,
    `--user-data-dir=${dossierProfilChromium()}`,
    `--remote-debugging-port=${config.chromiumDebugPort}`,
    urlDepart,
  ];
  debutChromium = Date.now();
  urlChromiumAffichee = derniereUrlDemandee;

  logger.debug(`Lancement Chromium (persistant) : ${config.chromiumPath} ${args.join(' ')}`);
  descripteurChromium = lancerExecutable(config.chromiumPath, args, {
    onExit: (code) => {
      logger.warn(`Chromium terminé (code=${code}) — relance dans 2s…`);
      descripteurChromium = null;
      urlChromiumAffichee = null;
      fermerCdp();
      setTimeout(garantirChromiumDemarre, 2000);
    },
  });
}

function garantirChromiumDemarre() {
  if (!descripteurChromium) lancerChromiumPersistant();
}

function fermerCdp() {
  try { cdpWs?.close(); } catch { /* ignore */ }
  cdpWs = null;
  cdpCibleId = null;
  cdpEnAttente.forEach(({ reject }) => reject(new Error('Connexion CDP fermée')));
  cdpEnAttente.clear();
}

// Interroge l'endpoint HTTP de debug de Chromium pour récupérer l'URL du WebSocket CDP
// de son onglet — avec quelques tentatives, le temps que Chromium démarre.
function recupererCibleCdp(tentativesRestantes = 20) {
  return new Promise((resolve, reject) => {
    const essayer = (restantes) => {
      const req = http.get(
        { host: '127.0.0.1', port: config.chromiumDebugPort, path: '/json/list', timeout: 1000 },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              const cibles = JSON.parse(Buffer.concat(chunks).toString());
              const page = cibles.find((c) => c.type === 'page');
              if (!page) throw new Error('Aucun onglet trouvé');
              resolve(page);
            } catch (err) {
              retenter(restantes, err);
            }
          });
        }
      );
      req.on('error', (err) => retenter(restantes, err));
      req.on('timeout', () => { req.destroy(); retenter(restantes, new Error('Timeout')); });
    };

    const retenter = (restantes, err) => {
      if (restantes <= 0) return reject(err);
      setTimeout(() => essayer(restantes - 1), 300);
    };

    essayer(tentativesRestantes);
  });
}

function connecterCdp() {
  if (cdpWs && cdpWs.readyState === WebSocket.OPEN) return Promise.resolve(cdpWs);

  return recupererCibleCdp().then((cible) => new Promise((resolve, reject) => {
    cdpCibleId = cible.id;
    const socket = new WebSocket(cible.webSocketDebuggerUrl);

    socket.on('open', () => { cdpWs = socket; resolve(socket); });
    socket.on('error', (err) => reject(err));
    socket.on('close', () => { if (cdpWs === socket) cdpWs = null; });

    socket.on('message', (data) => {
      try {
        const msg = JSON.parse(data);
        const attente = cdpEnAttente.get(msg.id);
        if (attente) {
          cdpEnAttente.delete(msg.id);
          if (msg.error) attente.reject(new Error(msg.error.message));
          else attente.resolve(msg.result);
        }
      } catch { /* ignore messages non-JSON */ }
    });
  }));
}

function cdpEnvoyer(method, params = {}) {
  return connecterCdp().then((socket) => new Promise((resolve, reject) => {
    const id = cdpProchainId++;
    cdpEnAttente.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));

    setTimeout(() => {
      if (cdpEnAttente.has(id)) {
        cdpEnAttente.delete(id);
        reject(new Error(`Timeout CDP sur ${method}`));
      }
    }, 5000);
  }));
}

async function naviguerChromiumPersistant(url) {
  derniereUrlDemandee = url;
  garantirChromiumDemarre();
  try {
    urlChromiumAffichee = null;
    await cdpEnvoyer('Page.navigate', { url });
    urlChromiumAffichee = url;
    if (cdpCibleId) await cdpEnvoyer('Target.activateTarget', { targetId: cdpCibleId });
  } catch (err) {
    logger.warn(`Erreur navigation Chromium (${url}) : ${err.message}`);
  }
}

// ── Chromium — mode B : relance à chaque média ───────────────────────────
// (repli WSL → Chrome Windows, cf. note en tête de fichier)

function afficherChromiumParRelance(url) {
  descripteurChromium?.tuer();
  const args = [...ARGS_CHROMIUM_BASE, `--user-data-dir=${dossierProfilChromium()}`, url];

  logger.debug(`Lancement : ${config.chromiumPath} ${args.join(' ')}`);
  descripteurChromium = lancerExecutable(config.chromiumPath, args);
  urlChromiumAffichee = url;
}

// ── Dispatch selon le mode ────────────────────────────────────────────────

async function afficherDansChromium(url) {
  if (estWslVersChromiumWindows()) {
    afficherChromiumParRelance(url);
  } else {
    await naviguerChromiumPersistant(url);
  }
}

// ── Rendu des différents types de médias ─────────────────────────────────

function afficherImage(filename) {
  const fichier = cache.cheminMedia(filename);
  return afficherDansChromium(urlFichierPourChromium(fichier));
}

// Vérifie l'accessibilité réseau de l'URL avant navigation — évite d'afficher
// la page d'erreur native de Chromium (le petit dinosaure) en cas de coupure
// internet. N'importe quelle réponse HTTP compte comme "joignable" : seule une
// vraie erreur réseau (DNS, connexion refusée, timeout) est considérée en panne.
function urlJoignable(url, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let cible;
    try { cible = new URL(url); } catch { return resolve(false); }

    const lib = cible.protocol === 'https:' ? https : http;
    const req = lib.request(url, { method: 'HEAD', timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

async function afficherUrl(url) {
  if (!(await urlJoignable(url))) {
    logger.warn(`URL injoignable — affichage page de panne à la place : ${url}`);
    return afficherPanne();
  }
  return afficherDansChromium(url);
}

// ── Contenu de panne du groupe ───────────────────────────────────────────

// Contenu de panne du groupe, défini par le portail (null : page panne.htm du player).
function definirContenuPanne(panne) {
  const nouveau = panne && ['image', 'video'].includes(panne.type) ? panne : null;
  if (contenuPanne && nouveau && nouveau.filename !== contenuPanne.filename && cache.mediaExiste(contenuPanne.filename)) {
    panneDeSecours = contenuPanne;
  }
  if (!nouveau) panneDeSecours = null;
  contenuPanne = nouveau;
}

// Contenu de panne prêt à être diffusé (fichier entièrement téléchargé), sinon null.
// Pendant le téléchargement d'un nouveau contenu, l'ancien reste à l'écran.
function panneDisponible() {
  if (!contenuPanne) return null;
  if (cache.mediaExiste(contenuPanne.filename)) return contenuPanne;
  return panneDeSecours && cache.mediaExiste(panneDeSecours.filename) ? panneDeSecours : null;
}

// Affiche le contenu de panne ; ne fait rien s'il est déjà à l'écran (la boucle de
// diffusion rappelle cette fonction toutes les 30 s). Renvoie vrai s'il a été (ré)affiché.
async function afficherContenuPanne(panne) {
  if (panne.type === 'video') {
    if (videoEnCours && videoEnBoucle === panne.filename) return false;
    afficherVideo(panne.filename, { boucle: true });
    return true;
  }
  tuerVlc();
  const url = urlFichierPourChromium(cache.cheminMedia(panne.filename));
  if (urlChromiumAffichee === url) return false;
  await afficherDansChromium(url);
  return true;
}

function afficherPanne() {
  const panne = panneDisponible();
  if (panne) {
    logger.warn(`Affichage du contenu de panne du groupe : ${panne.nom || panne.filename}`);
    return afficherContenuPanne(panne);
  }
  tuerVlc();
  const urlPanne = urlFichierPourChromium(path.join(__dirname, 'panne.htm'));
  logger.warn(`Affichage page de panne : ${urlPanne}`);
  return afficherDansChromium(urlPanne);
}

function afficherTexte(texte) {
  const escaped = texte
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const { fond, couleur, taillePx } = config.texte;
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:100%;height:100%;background:${fond};display:flex;align-items:center;justify-content:center}
p{color:${couleur};font-size:${taillePx}px;font-family:sans-serif;text-align:center;padding:60px;line-height:1.4;max-width:1400px}
</style></head><body><p>${escaped}</p></body></html>`;
  const tmpFile = path.join(os.tmpdir(), 'spotlook-text.html');
  fs.writeFileSync(tmpFile, html, 'utf8');
  return afficherDansChromium(urlFichierPourChromium(tmpFile));
}

async function afficherMedia(item) {
  const { type, filename, url } = item.media;

  try {
    if (type === 'video') {
      afficherVideo(filename);
      return;
    }

    // Un média non-vidéo prend le relai : on referme VLC s'il était affiché,
    // Chromium (déjà ouvert en dessous, ou relancé selon le mode) reprend la main.
    tuerVlc();

    switch (type) {
      case 'image': await afficherImage(filename); break;
      case 'url':   await afficherUrl(url);        break;
      case 'text':  await afficherTexte(url);       break;
      default:
        logger.warn(`Type de média inconnu : ${type}`);
    }
  } catch (err) {
    logger.error(`Erreur affichage média : ${err.message}`);
  }
}

// Aucun créneau planifié : même page que la panne (panne.htm, personnalisable
// localement). Pas de rechargement si elle est déjà affichée — la boucle rappelle
// cette fonction toutes les 30s et relancerait les animations de la page.
async function afficherEcranAttente() {
  const panne = panneDisponible();
  if (panne) {
    try {
      if (await afficherContenuPanne(panne)) logger.info(`Aucun contenu à diffuser — contenu de panne du groupe : ${panne.nom || panne.filename}`);
    } catch (err) {
      logger.error(`Erreur affichage du contenu de panne : ${err.message}`);
    }
    return;
  }
  tuerVlc();
  const urlPanne = urlFichierPourChromium(path.join(__dirname, 'panne.htm'));
  if (urlChromiumAffichee === urlPanne) return;
  logger.info('Aucun contenu à diffuser — affichage de panne.htm');
  try {
    await afficherDansChromium(urlPanne);
  } catch (err) {
    logger.error(`Erreur affichage écran d'attente : ${err.message}`);
  }
}

// Heure de veille programmée (portail > groupe d'écrans) : écran noir pur, sans
// VLC — évite tout risque lié à l'accélération vidéo pendant cette période.
async function afficherVeille() {
  tuerVlc();
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
html,body{width:100%;height:100%;margin:0;background:#000}
</style></head><body></body></html>`;
  const tmpFile = path.join(os.tmpdir(), 'spotlook-veille.html');
  fs.writeFileSync(tmpFile, html, 'utf8');
  try {
    await afficherDansChromium(urlFichierPourChromium(tmpFile));
  } catch (err) {
    logger.error(`Erreur affichage écran de veille : ${err.message}`);
  }
}

// ── Fenêtres d'erreur de Windows ─────────────────────────────────────────
// Par défaut, un programme qui plante reste ouvert derrière une fenêtre d'erreur
// (« chrome.exe - Erreur d'application ») jusqu'à ce qu'on clique : le player ne
// voit pas l'arrêt et ne relance rien. DontShowUI (compte de l'utilisateur, sans
// droits administrateur) fait fermer le programme tout de suite. L'installeur règle
// en plus ErrorMode pour toute la machine.
function couperFenetresErreurWindows() {
  if (os.platform() !== 'win32') return;
  const r = spawnSync('reg.exe', ['add', 'HKCU\\Software\\Microsoft\\Windows\\Windows Error Reporting',
    '/v', 'DontShowUI', '/t', 'REG_DWORD', '/d', '1', '/f'], { stdio: 'ignore', windowsHide: true });
  if (r.status !== 0) logger.warn('Impossible de couper les fenêtres d\'erreur de Windows (DontShowUI)');
}

// ── Surveillance de Chromium et relance de nuit (mode persistant) ─────────

const INTERVALLE_SURVEILLANCE_MS = 60_000;
const DELAI_DEMARRAGE_CHROMIUM_MS = 60_000; // laisse Chromium démarrer avant de le juger
const ECHECS_AVANT_RELANCE = 2;
const DUREE_MIN_AVANT_RELANCE_NUIT_MS = 20 * 3600_000;
let echecsSurveillance = 0;
let relanceEnCours = false;

// Ferme Chromium (et une éventuelle fenêtre d'erreur Windows restée ouverte) ;
// sa fin déclenche la relance automatique (onExit de lancerChromiumPersistant).
function relancerChromium(raison) {
  if (relanceEnCours || !descripteurChromium) return;
  relanceEnCours = true;
  echecsSurveillance = 0;
  logger.warn(`Relance de Chromium : ${raison}`);
  fermerCdp();
  descripteurChromium.tuer();
  if (os.platform() === 'win32') {
    try { spawnSync('taskkill.exe', ['/F', '/IM', 'WerFault.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
  }
  setTimeout(() => { relanceEnCours = false; }, 10_000);
}

// Chromium planté, figé, ou page plantée : il ne répond plus à une question simple.
async function surveillerChromium() {
  if (!descripteurChromium || relanceEnCours) return;
  if (Date.now() - debutChromium < DELAI_DEMARRAGE_CHROMIUM_MS) return;
  const debutVerifie = debutChromium;
  try {
    await cdpEnvoyer('Runtime.evaluate', { expression: '1+1', returnByValue: true });
    echecsSurveillance = 0;
  } catch (err) {
    // Chromium relancé entre-temps (relance de nuit…) : pas un échec
    if (relanceEnCours || debutChromium !== debutVerifie) return;
    echecsSurveillance++;
    logger.warn(`Chromium ne répond pas (${echecsSurveillance}/${ECHECS_AVANT_RELANCE}) : ${err.message}`);
    if (echecsSurveillance >= ECHECS_AVANT_RELANCE) {
      echecsSurveillance = 0;
      relancerChromium('ne répond plus');
    }
  }
}

// Une fois par nuit (heure CHROMIUM_RELANCE_HEURE, 4 h par défaut), Chromium ouvert
// depuis plus de 20 h est relancé pour libérer sa mémoire — jamais pendant une vidéo
// (le nouveau Chromium passerait par-dessus VLC).
function relanceDeNuitSiBesoin(maintenant = new Date()) {
  if (config.chromiumRelanceHeure < 0 || !descripteurChromium || videoEnCours) return;
  if (maintenant.getHours() !== config.chromiumRelanceHeure) return;
  if (Date.now() - debutChromium < DUREE_MIN_AVANT_RELANCE_NUIT_MS) return;
  relancerChromium('relance de nuit (libère la mémoire)');
}

// Prépare Chromium dès le démarrage du player (mode persistant uniquement — en mode
// relance il n'y a rien à préchauffer, chaque média relance son propre process).
function initialiser() {
  couperFenetresErreurWindows();
  viderCrashdumpVlc();
  if (!estWslVersChromiumWindows()) {
    garantirChromiumDemarre();
    setInterval(() => { surveillerChromium(); relanceDeNuitSiBesoin(); }, INTERVALLE_SURVEILLANCE_MS);
  }
}

// Arrêt propre des processus (VLC ponctuel + Chromium) — utilisé à l'arrêt du player.
function tuerProcessusActuel() {
  tuerVlc();
  fermerCdp();
  descripteurChromium?.tuer();
  descripteurChromium = null;
}

module.exports = { initialiser, afficherMedia, afficherEcranAttente, afficherVeille, afficherPanne, definirContenuPanne, tuerProcessusActuel };
