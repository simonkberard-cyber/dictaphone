# Dictaphone MP3 (Statique)

Version 100 % statique (HTML / CSS / JS) avec encodage MP3 directement dans le navigateur via `lame.min.js`.

## Déploiement sur `simonberard.monster/dictaphone`

### Option A — Dépôt GitHub dédié (`dictaphone`)
1. Crée un dépôt GitHub nommé `dictaphone` sur ton compte `simonberard`.
2. Pousse le contenu de ce dossier dans le dépôt.
3. Active **Settings → Pages → Deploy from a branch (`main` / `/ (root)`)**.
4. Comme ton domaine `simonberard.monster` est déjà configuré sur GitHub Pages, le dépôt sera servi automatiquement sur `https://simonberard.monster/dictaphone/`.

### Option B — Sous-dossier de ton dépôt principal
1. Copie ce dossier sous `/dictaphone/` dans ton dépôt `simonberard.monster`.
2. Commit & push : tous les chemins (`./style.css`, `./app.js`, `./lame.min.js`) sont relatifs.

## Test en local
```bash
python3 -m http.server 8080
```
Puis ouvre `http://localhost:8080`.
