<#
  Cree dans le menu Demarrer de Windows deux raccourcis pour le player Spotlook :
    - "Arreter le player Spotlook"  -> arreter.bat
    - "Demarrer le player Spotlook" -> lancer-silencieux.vbs
  Ensuite : touche Windows, taper "arreter" (ou "spotlook"), Entree.
  Ils apparaissent aussi dans "Tous". Pour les avoir dans "Epingle" :
  clic droit sur le raccourci > "Epingler au menu Demarrer" (Windows 11
  ne permet pas a un script d'epingler lui-meme).

  Appele par install-windows.ps1 ; peut aussi etre lance seul sur un player
  deja installe (pas besoin d'etre administrateur) :
    powershell -ExecutionPolicy Bypass -File .\creer-raccourcis.ps1

  Note : fichier en ASCII pur (PowerShell 5.1 lit les scripts sans BOM en
  Windows-1252) ; les accents des noms sont produits avec [char].
#>

$ErrorActionPreference = 'Stop'
$dossier = Split-Path -Parent $MyInvocation.MyCommand.Path

# Menu Demarrer de l'utilisateur (celui dont la session lance le player)
$menu = [Environment]::GetFolderPath('Programs')
$e = [char]0x00EA   # e accent circonflexe
$eA = [char]0x00E9  # e accent aigu

$raccourcis = @(
  @{
    Nom         = "Arr${e}ter le player Spotlook"
    Cible       = Join-Path $dossier 'arreter.bat'
    Arguments   = ''
    Icone       = "$env:SystemRoot\System32\shell32.dll,27"
    Description = "Arr${e}te le player Spotlook (node, Chrome et VLC lanc${eA}s par lui)"
  },
  @{
    Nom         = "D${eA}marrer le player Spotlook"
    Cible       = "$env:SystemRoot\System32\wscript.exe"
    Arguments   = '"' + (Join-Path $dossier 'lancer-silencieux.vbs') + '"'
    Icone       = "$env:SystemRoot\System32\shell32.dll,137"
    Description = "Relance le player Spotlook (sans fen${e}tre)"
  }
)

$shell = New-Object -ComObject WScript.Shell
foreach ($r in $raccourcis) {
  $chemin = Join-Path $menu ($r.Nom + '.lnk')
  $lnk = $shell.CreateShortcut($chemin)
  $lnk.TargetPath       = $r.Cible
  $lnk.Arguments        = $r.Arguments
  $lnk.WorkingDirectory = $dossier
  $lnk.IconLocation     = $r.Icone
  $lnk.Description      = $r.Description
  $lnk.Save()
  Write-Host "Raccourci cree : $chemin" -ForegroundColor Green
}

Write-Host ""
Write-Host "Touche Windows, tapez 'arreter' ou 'spotlook', puis Entree."
Write-Host "Pour les epingler : clic droit sur le raccourci > Epingler au menu Demarrer."
