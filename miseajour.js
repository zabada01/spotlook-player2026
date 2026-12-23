/**
 * Mise à jour automatique du player depuis GitHub.
 *
 * Les PC des sites sont des copies (git clone) du dépôt public spotlook-player2026.
 * Au démarrage du player et une fois par nuit, on demande à GitHub s'il y a une
 * nouvelle version (git fetch). Si oui : git merge --ff-only, npm install si
 * package.json a changé, puis le player se relance (demarrer-boucle.bat le relance).
 *
 * Garde-fous :
 *  - Windows seulement (seule plateforme relancée automatiquement par une boucle) ;
 *  - jamais dans le dépôt de développement spotlook-portal (le player n'y est qu'un sous-dossier) ;
 *  - rien n'est fait si des fichiers suivis ont été modifiés sur place, ou si la
 *    version locale n'est pas un ancêtre de celle de GitHub (rien n'est écrasé) ;
 *  - si npm install échoue, retour à la version d'avant ;
 *  - pas de réseau : on continue avec la version actuelle, sans attendre.
 */

const { execFile } = require('child_process');
const path   = require('path');
const logger = require('./logger');
const config = require('./config');

// Fichiers lus par Windows au démarrage de la session (boucle, raccourci clavier) :
// s'ils changent, seul un redémarrage du PC les remet en service proprement
// (cmd relit un .bat en cours d'exécution au fil de l'eau).
const FICHIERS_LANCEMENT = ['demarrer-boucle.bat', 'lancer-silencieux.vbs', 'raccourci-arret.ps1'];

let enCours = false;
let raisonDejaSignalee = null;

function executer(commande, args, timeoutMs, { shell = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile(commande, args, {
      cwd: __dirname,
      timeout: timeoutMs,
      windowsHide: true,
      shell,
      maxBuffer: 10 * 1024 * 1024,
      // Jamais de fenêtre de mot de passe : le dépôt est public
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    }, (err, stdout, stderr) => {
      if (err) {
        const lignes = (stderr || '').toString().trim().split(/\r?\n/).filter(Boolean);
        const detail = lignes.find((l) => /error|fatal/i.test(l) && !/complete log/i.test(l)) || lignes.pop()
          || (err.killed ? `pas de réponse après ${timeoutMs / 1000}s` : err.message);
        const nom = commande === 'git' ? `git ${args.find((x, i) => i > 1) ?? ''}` : commande.split(' ').slice(0, 2).join(' ');
        return reject(new Error(`${nom} : ${detail}`));
      }
      resolve(stdout.toString().trim());
    });
  });
}

// safe.directory : le dossier a pu être cloné par un autre compte Windows (administrateur)
// que celui qui fait tourner le player ; git refuserait alors d'y travailler.
const git = (args, timeoutMs = 15_000) =>
  executer('git', ['-c', `safe.directory=${__dirname.replace(/\\/g, '/')}`, ...args], timeoutMs);

// Commande fixe, sans valeur venue de l'extérieur : le shell est nécessaire pour npm.cmd sous Windows
const installerDependances = () =>
  executer('npm install --omit=dev --no-audit --no-fund', [], 10 * 60_000, { shell: true });

function memeDossier(a, b) {
  const na = path.resolve(a), nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

// Raison pour laquelle la mise à jour automatique ne s'applique pas ici (null : elle s'applique).
async function raisonDeNePasMettreAJour() {
  if (!config.miseAJourAuto) return 'désactivée (MISE_A_JOUR_AUTO=0)';
  if (config.plateforme !== 'windows') return `pas prise en charge sur cette plateforme (${config.plateforme})`;
  let racine;
  try { racine = await git(['rev-parse', '--show-toplevel']); }
  catch { return 'pas de dépôt git (dossier copié à la main)'; }
  if (!memeDossier(racine, __dirname)) return 'dossier de développement (le player est un sous-dossier du dépôt)';
  try { await git(['rev-parse', '--abbrev-ref', '@{u}']); }
  catch { return 'pas de branche GitHub suivie'; }
  return null;
}

/**
 * Cherche et installe une nouvelle version. Ne lève jamais d'erreur.
 * @returns {Promise<null | { redemarrerPC: boolean }>} null : rien de changé.
 */
async function verifier(moment) {
  if (enCours) return null;
  enCours = true;
  try {
    const raison = await raisonDeNePasMettreAJour();
    if (raison) {
      if (raison !== raisonDejaSignalee) logger.info(`Mise à jour automatique : ${raison}`);
      raisonDejaSignalee = raison;
      return null;
    }

    logger.info(`Mise à jour (${moment}) : recherche d'une nouvelle version sur GitHub…`);
    await git(['fetch', '--quiet'], moment === 'démarrage' ? 30_000 : 120_000);
    const avant = await git(['rev-parse', 'HEAD']);
    const apres = await git(['rev-parse', '@{u}']);
    if (avant === apres) {
      logger.info(`Mise à jour : le player est à jour (${config.playerVersion})`);
      return null;
    }

    try { await git(['merge-base', '--is-ancestor', avant, apres]); }
    catch {
      logger.warn('Mise à jour annulée : la version de ce PC ne précède pas celle de GitHub (modifiée sur place ?) — à vérifier sur le site');
      return null;
    }
    const modifies = await git(['diff', '--name-only', 'HEAD']);
    if (modifies) {
      logger.warn(`Mise à jour annulée : fichiers modifiés sur ce PC (${modifies.split(/\r?\n/).join(', ')})`);
      return null;
    }

    const changes = (await git(['diff', '--name-only', avant, apres])).split(/\r?\n/).filter(Boolean);
    const nbCommits = await git(['rev-list', '--count', `${avant}..${apres}`]);
    logger.info(`Mise à jour : nouvelle version trouvée (${nbCommits} modification(s), ${avant.slice(0, 7)} → ${apres.slice(0, 7)})`);

    await git(['merge', '--ff-only', '--quiet', apres], 60_000);

    if (changes.includes('package.json')) {
      logger.info('Mise à jour : installation des dépendances (npm install)…');
      try {
        await installerDependances();
      } catch (err) {
        logger.error(`Mise à jour : échec de npm install (${err.message}) — retour à la version précédente`);
        await git(['reset', '--hard', '--quiet', avant], 60_000).catch((e) => logger.error(`Retour impossible : ${e.message}`));
        await installerDependances()
          .catch((e) => logger.error(`npm install de la version précédente : ${e.message}`));
        return null;
      }
    }

    const redemarrerPC = changes.some((f) => FICHIERS_LANCEMENT.includes(f));
    logger.info(`Mise à jour installée (${changes.length} fichier(s) : ${changes.join(', ')})`);
    return { redemarrerPC };
  } catch (err) {
    logger.warn(`Mise à jour impossible pour le moment, le player continue avec sa version actuelle : ${err.message}`);
    return null;
  } finally {
    enCours = false;
  }
}

/**
 * Lance la vérification de nuit (heure MISE_A_JOUR_HEURE, 4 h par défaut), une fois par jour.
 * @param {(maj: {redemarrerPC: boolean}) => void} appliquer appelé quand une version a été installée
 */
function planifierNuit(appliquer) {
  if (config.miseAJourHeure < 0) return;
  let dernierJour = new Date().toDateString(); // pas de 2e vérification le jour du démarrage
  setInterval(async () => {
    const maintenant = new Date();
    if (maintenant.getHours() !== config.miseAJourHeure) return;
    const jour = maintenant.toDateString();
    if (jour === dernierJour) return;
    dernierJour = jour;
    const maj = await verifier('nuit');
    if (maj) appliquer(maj);
  }, 60_000);
}

module.exports = { verifier, planifierNuit, FICHIERS_LANCEMENT };
