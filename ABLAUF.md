# Ablauf: Podcasts ohne Werbung

Ziel: Morgens die App öffnen, auf die Kachel tippen, die Folge läuft ohne Werbung.

## Was wo liegt

| Teil | Ort |
|---|---|
| App | `index.html` (GitHub Pages) |
| Podcast-Liste | Google-Tabelle, gespiegelt in `data/config.json` |
| Feeds für die App, gehörte Folge | Google Apps Script (`Code.gs`) |
| Nachtlauf | `.github/workflows/werbefrei.yml` |
| Audiodateien (nur ohne Werbung) | Cloudflare R2, Bucket `podcasts` |
| Welche Folgen und Sprungmarken | `data/analysis.json`, `data/werbefrei.json` |

## Handelsblatt (`tools/handelsblatt.py`)

- Wird mit einem schlichten Programm-Abruf geladen; so liefert der Anbieter die Folge ohne Werbung. Geschnitten wird nichts.
- Sprungmarken: Der Gong vor jedem Thema wird durch Vergleich mit den letzten Folgen gefunden, der Titel ist der gesprochene Anfang danach. Das erste Thema wird über die Sprechpause nach der Übersicht gefunden.
- Gespeichert bleibt nur die neueste Folge (`h/` im Speicher).
- **Kann brechen,** wenn der Anbieter auch solchen Abrufen Werbung beimischt (dann steht "(mit Werbung!)" im Titel in `data/analysis.json` und der Lauf meldet eine Warnung) oder wenn sich der Aufbau der Sendung ändert.

## Fest & Flauschig (`tools/werbefrei.py`)

- Spots stehen zwischen zwei Pausen von rund 2 Sekunden. Diese Abschnitte werden transkribiert, ein freies Sprachmodell entscheidet, ob es Werbung ist, dann wird geschnitten.
- Gespeichert werden höchstens 3 Folgen: die gerade gehörte und die neuesten (`f/` im Speicher).
- Gehörte Folgen verschwinden aus der Liste.
- An wenigen Folgen erprobt; einzelne Spots können durchrutschen. Welche Stellen geschnitten wurden, steht in `data/werbefrei.json`.

## Zeiten

Der Nachtlauf startet zwischen etwa 5 und 9 Uhr (Winterzeit) alle 20 Minuten. GitHub startet Zeitpläne oft verspätet. Fehlt die neue Folge morgens: GitHub → Actions → **Werbefreie Folgen** → **Run workflow** (dauert wenige Minuten).

## Einmalige Einrichtung

1. **Cloudflare:** R2 freischalten, Bucket `podcasts`, unter Settings die *Public Development URL* (r2.dev) aktivieren. API-Token mit *Object Read & Write* nur für diesen Bucket.
2. **GitHub-Secrets:** `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT` (`https://….r2.cloudflarestorage.com`).
3. **Apps Script:** Inhalt von `Code.gs` einfügen, dann Bereitstellen → Bereitstellungen verwalten → Neue Version.
4. **App:** unten "Speicher-Adresse eingeben" und die `https://pub-….r2.dev` eintragen (pro Gerät einmal).

Die r2.dev-Adresse ist das Geheimnis: Wer sie kennt, kann die Dateien laden. Sie steht deshalb nirgends im Repository.

## Kosten

Der Nachtlauf kostet nichts (öffentliches Repository, freie Modelle). Cloudflare R2 ist bis 10 GB kostenlos, gebraucht wird weit unter 1 GB. Die übrige Analyse mit Frage in der App (z. B. HeuteMorgen, Echo der Zeit) läuft weiter über OpenRouter.

## Fehlersuche

| Problem | Prüfen |
|---|---|
| Folge hat Werbung | Ist die Speicher-Adresse eingetragen? Lief der Nachtlauf (Actions)? |
| Kein Ton | Speicher-Adresse richtig? Public Development URL bei Cloudflare aktiv? |
| Gehörte Folge wird gelöscht | Apps Script in neuer Version bereitgestellt? |
