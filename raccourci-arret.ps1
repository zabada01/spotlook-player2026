<#
  Raccourci clavier pour arreter le player Spotlook : Ctrl + Maj + Q
  (meme touche que les autres logiciels Spotlook), meme quand VLC ou Chrome
  occupe tout l'ecran et ne laisse pas atteindre le menu Demarrer.

  Lance sans fenetre par demarrer-boucle.bat. La touche est reservee aupres
  de Windows (RegisterHotKey) : elle marche quel que soit le programme au
  premier plan. Si elle est deja reservee (raccourci deja actif, player
  relance), ce script s'arrete sans rien faire.
  Appui sur Ctrl + Maj + Q : lance arreter.ps1 (node, Chrome, VLC), puis se termine.

  Note : fichier en ASCII pur (PowerShell 5.1).
#>

$dossier = Split-Path -Parent $MyInvocation.MyCommand.Path

Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class RaccourciSpotlook {
  [StructLayout(LayoutKind.Sequential)]
  struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int x; public int y; }
  [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hWnd, int id, uint mods, uint vk);
  [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hWnd, int id);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hWnd, uint min, uint max);
  const uint MOD_CONTROL = 0x2, MOD_SHIFT = 0x4, MOD_NOREPEAT = 0x4000, WM_HOTKEY = 0x312;

  // Attend Ctrl + Maj + Q ; faux si la touche est deja reservee ailleurs.
  public static bool Attendre() {
    if (!RegisterHotKey(IntPtr.Zero, 1, MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT, 0x51)) return false;
    try {
      MSG msg;
      while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
        if (msg.message == WM_HOTKEY) return true;
      }
      return false;
    } finally {
      UnregisterHotKey(IntPtr.Zero, 1);
    }
  }
}
"@

if ([RaccourciSpotlook]::Attendre()) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File (Join-Path $dossier 'arreter.ps1')
}
