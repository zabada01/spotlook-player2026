<#
  Installe le client de diffusion Spotlook sur une machine Windows native.
  A executer depuis une invite PowerShell, dans le dossier client-player
  (de preference en administrateur, pour l'installation des dependances
  via winget et la creation de la tache planifiee).

  Usage : .\install-windows.ps1

  Note : ce fichier est volontairement en ASCII pur (sans accents) car
  PowerShell 5.1 lit les scripts sans BOM en Windows-1252 par defaut,
  ce qui casse le parsing des caracteres accentues.
#>

$ErrorActionPreference = 'Stop'
$dossier = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $dossier

$estAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $estAdmin) {
  Write-Warning "Cette invite PowerShell n'est pas en mode administrateur."
  Write-Warning "La creation de la tache planifiee (etape 6) va echouer sans ce droit."
  Write-Warning "Ferme cette fenetre et relance-la via clic droit > 'Executer en tant qu'administrateur', puis relance ce script."
  $reponse = Read-Host "Continuer quand meme (les etapes 1 a 5 fonctionneront, pas l'etape 6) ? (o/N)"
  if ($reponse -notmatch '^[oOyY]') { exit 1 }
}

function EcrireEtape($texte) {
  Write-Host ""
  Write-Host "==> $texte" -ForegroundColor Cyan
}

function CommandeExiste($nom) {
  return [bool](Get-Command $nom -ErrorAction SilentlyContinue)
}

function ProposerInstallViaWinget($id, $nomAffiche) {
  if (-not (CommandeExiste 'winget')) {
    Write-Warning "winget indisponible sur cette machine - installe $nomAffiche manuellement puis relance ce script."
    return $false
  }
  $reponse = Read-Host "$nomAffiche n'est pas detecte. L'installer maintenant via winget ? (o/N)"
  if ($reponse -notmatch '^[oOyY]') { return $false }
  winget install --id $id -e --accept-source-agreements --accept-package-agreements
  return $true
}

# --- 1. Node.js ------------------------------------------------------------
EcrireEtape "Verification de Node.js"
if (-not (CommandeExiste 'node')) {
  ProposerInstallViaWinget 'OpenJS.NodeJS.LTS' 'Node.js' | Out-Null
  Write-Host "Ferme et rouvre cette invite PowerShell pour que 'node' soit reconnu, puis relance ce script." -ForegroundColor Yellow
  exit 0
}
Write-Host "Node.js detecte : $(node --version)"

# --- 2. Chrome ---------------------------------------------------------------
EcrireEtape "Verification de Google Chrome"
$cheminChrome = "$Env:ProgramFiles\Google\Chrome\Application\chrome.exe"
if (-not (Test-Path $cheminChrome)) {
  ProposerInstallViaWinget 'Google.Chrome' 'Google Chrome' | Out-Null
}

# --- 3. VLC ------------------------------------------------------------------
EcrireEtape "Verification de VLC"
$cheminVlc = "$Env:ProgramFiles\VideoLAN\VLC\vlc.exe"
if (-not (Test-Path $cheminVlc)) {
  ProposerInstallViaWinget 'VideoLAN.VLC' 'VLC' | Out-Null
}

# --- 3b. Pas de fenetre d'erreur Windows ---------------------------------------
# Sans ce reglage, Chrome ou VLC qui plante reste bloque derriere une fenetre
# d'erreur (clic OK attendu) et le player ne peut pas le relancer.
# DontShowUI : pas de fenetre "a cesse de fonctionner" (rapport d'erreur Windows).
# ErrorMode = 2 : pas de fenetre "Erreur d'application" ; l'erreur va dans
# l'observateur d'evenements. Le player regle aussi DontShowUI pour l'utilisateur.
EcrireEtape "Desactivation des fenetres d'erreur de Windows"
try {
  New-Item -Path 'HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting' -Force | Out-Null
  Set-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting' -Name 'DontShowUI' -Value 1 -Type DWord
  Set-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Windows' -Name 'ErrorMode' -Value 2 -Type DWord
  Write-Host "Fenetres d'erreur desactivees (pris en compte au prochain redemarrage du PC)." -ForegroundColor Green
} catch {
  Write-Warning "Reglage impossible : $($_.Exception.Message) (PowerShell doit etre en administrateur)."
}

# --- 4. Dependances npm --------------------------------------------------------
EcrireEtape "Installation des dependances npm"
npm install --omit=dev

# --- 5. Configuration (.env) --------------------------------------------------
EcrireEtape "Configuration"
$fichierEnv = Join-Path $dossier '.env'
if (Test-Path $fichierEnv) {
  Write-Host "Un fichier .env existe deja - conserve tel quel."
} else {
  $serveur = Read-Host "URL du serveur Spotlook (ex: http://192.168.1.10:3000)"
  $token   = Read-Host "Token de cet ecran (Portail > Ecrans > Enregistrer un ecran)"

  @"
SERVER_URL=$serveur
SCREEN_TOKEN=$token
CACHE_DIR=C:\spotlook-cache
PLATFORM=windows
LOG_LEVEL=info
"@ | Set-Content -Path $fichierEnv -Encoding UTF8

  Write-Host "Fichier .env cree."
}

# --- 6. Tache planifiee (lancement automatique a l'ouverture de session) -----
EcrireEtape "Configuration du lancement automatique"

$nomTache = 'SpotlookPlayer'
$vbsPath  = Join-Path $dossier 'lancer-silencieux.vbs'
$tacheCreee = $false

try {
  if (Get-ScheduledTask -TaskName $nomTache -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $nomTache -Confirm:$false
  }

  $action      = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbsPath`""
  $declencheur = New-ScheduledTaskTrigger -AtLogOn
  $parametres  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

  Register-ScheduledTask -TaskName $nomTache -Action $action -Trigger $declencheur `
    -Settings $parametres -Description "Lance le player Spotlook a l'ouverture de session" | Out-Null

  $tacheCreee = $true
  Write-Host "Tache planifiee '$nomTache' creee." -ForegroundColor Green
  Write-Host "Le relancement automatique en cas de crash est gere par demarrer-boucle.bat (boucle avec 5s de delai)."
} catch {
  Write-Warning "Echec de la creation de la tache planifiee : $($_.Exception.Message)"
  Write-Warning "Cause la plus frequente : PowerShell doit tourner en administrateur pour cette etape."
  Write-Warning "Relance ce script via clic droit > 'Executer en tant qu'administrateur' pour activer le lancement automatique."
}

# --- 6b. Raccourcis dans le menu Demarrer (arreter / demarrer le player) ------
EcrireEtape "Raccourcis dans le menu Demarrer"
try {
  & (Join-Path $dossier 'creer-raccourcis.ps1')
} catch {
  Write-Warning "Raccourcis non crees : $($_.Exception.Message)"
}

# --- 7. Lancement immediat ----------------------------------------------------
if ($tacheCreee) {
  $reponse = Read-Host "`nLancer le player maintenant ? (o/N)"
  if ($reponse -match '^[oOyY]') {
    Start-ScheduledTask -TaskName $nomTache
    Write-Host "Player lance - les logs s'ecrivent dans player.log (plantages : player-crash.log)" -ForegroundColor Green
  }
} else {
  $reponse = Read-Host "`nLancer le player maintenant sans lancement automatique (test ponctuel) ? (o/N)"
  if ($reponse -match '^[oOyY]') {
    Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$vbsPath`""
    Write-Host "Player lance - les logs s'ecrivent dans player.log (plantages : player-crash.log)" -ForegroundColor Green
  }
}

Write-Host ""
Write-Host "Installation terminee." -ForegroundColor Green
Write-Host "Pour un vrai kiosque (demarrage sans intervention), configure la connexion"
Write-Host "automatique de session Windows : netplwiz, puis decoche la case de mot de passe."
Write-Host ""
Write-Host "Pour arreter le player : Ctrl + Maj + Q (meme si une video occupe l'ecran),"
Write-Host "ou touche Windows, tapez 'arreter', Entree"
Write-Host "(raccourci 'Arreter le player Spotlook', ou double-clic sur arreter.bat)."
Write-Host "Pour desinstaller la tache planifiee : Unregister-ScheduledTask -TaskName $nomTache"
