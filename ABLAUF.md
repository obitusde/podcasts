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

Jede Folge wird dreimal geladen und vollständig abgeschrieben (auf GitHub, kostenlos, 40–70 Minuten je Folge). Werbung wird auf drei Wegen gefunden:

1. **Sprache:** längere englische oder französische Stellen.
2. **Vergleich:** Was nicht in jedem Abruf vorkommt, ist eingesetzte Werbung.
3. **Inhalt:** Ein Sprachmodell bei OpenRouter (Gemini Flash Lite) liest die Abschrift und markiert Werbung jeder Art, auch von den Moderatoren gesprochene. Nur Text geht dorthin. In den ersten 4 Minuten zählt dieser Weg nicht, damit Titellied und Begrüßung erhalten bleiben.

- Gespeichert werden höchstens 3 Folgen: die gerade gehörte und die neuesten (`f/` im Speicher).
- Gehörte Folgen verschwinden aus der Liste.
- An wenigen Folgen erprobt; einzelne Spots können durchrutschen. Welche Stellen geschnitten wurden, steht in `data/werbefrei.json`.

## Eigene Podcasts und Serien

- Unter Android kann man in ARD Sounds auch **Teilen → Podcasts** wählen (App muss installiert sein; nach einer Änderung an der App ggf. neu installieren).
- In der App unten **+ Podcast hinzufügen**: Link (ARD Sounds, Apple Podcasts, Feed-Adresse) oder Namen eingeben. ARD-Sounds-Links werden direkt bei der ARD gelesen, sonst wird im Apple-Verzeichnis gesucht.
- Vor dem Hinzufügen einer Serie zeigt die App die Titel; angetippte Teile werden weggelassen (nur auf diesem Gerät gemerkt).
- **Serie:** Teil 1 zuerst, Teile laufen nacheinander. **Teil danach** markiert den laufenden als gehört. Wird der Knopf in den letzten 3 Minuten gedrückt, merkt sich die App die Abspannlänge und überspringt sie bei den folgenden Teilen (nur auf diesem Gerät).
- Sie stehen in der Google-Tabelle (ID beginnt mit `eigen-`), erscheinen ganz unten und lassen sich in der App mit × löschen. Andere Zeilen ändert die App nicht.
- Sie laufen weder durch die bezahlte Analyse noch wird Werbung geschnitten.
- Einmalig: `Code.gs` ins Apps Script einfügen, Funktion `tabelleTesten` ausführen (Zugriff erlauben), dann Bereitstellungen verwalten → Neue Version.

## Stelle und Hörprotokoll

- Die Stelle wird beim Hören alle 5 Sekunden gespeichert, dazu bei Pause, Wechsel und Verlassen der App (nur auf diesem Gerät).
- Unten in der App: **Hörprotokoll** zeigt die letzten 300 Abschnitte (wann, welche Folge, von wo bis wo, warum beendet), mit Knopf zum Kopieren. "App beendet" heisst: Android hat die App mittendrin geschlossen.
- **DLF Nachrichten:** Gibt es gerade keine Ausgabe ab der Mindestlänge, zeigt die App die letzte, die sie gesehen hat.

## Zeiten

Das Google-Skript startet den Lauf um etwa 5, 6, 7, 8 und 12 Uhr (Zeitgeber; einmal einrichten: im Apps Script die Funktion `zeitgeberEinrichten` ausführen). Der Zeitplan in GitHub bleibt als Reserve, ist aber unzuverlässig. Fehlt die neue Folge: GitHub → Actions → **Werbefreie Folgen** → **Run workflow** (Handelsblatt wenige Minuten, Fest & Flauschig etwa 1 Stunde je Folge).

## Einmalige Einrichtung

1. **Cloudflare:** R2 freischalten, Bucket `podcasts`, unter Settings die *Public Development URL* (r2.dev) aktivieren. API-Token mit *Object Read & Write* nur für diesen Bucket.
2. **GitHub-Secrets:** `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT` (`https://….r2.cloudflarestorage.com`).
3. **Apps Script:** Inhalt von `Code.gs` einfügen, dann Bereitstellen → Bereitstellungen verwalten → Neue Version.
4. **App:** unten "Speicher-Adresse eingeben" und die `https://pub-….r2.dev` eintragen (pro Gerät einmal).

Die r2.dev-Adresse ist das Geheimnis: Wer sie kennt, kann die Dateien laden. Sie steht deshalb nirgends im Repository.

## Kosten

Bei Fest & Flauschig kostet das Lesen der Abschrift etwa 1–2 US-Cent je Folge (OpenRouter, Secret `OPENROUTER_API_KEY`); alles andere im Nachtlauf ist kostenlos. Cloudflare R2 ist bis 10 GB kostenlos, gebraucht wird weit unter 1 GB. Die übrige Analyse mit Frage in der App (z. B. HeuteMorgen, Echo der Zeit) läuft weiter über OpenRouter.

## Fehlersuche

| Problem | Prüfen |
|---|---|
| Folge hat Werbung | Ist die Speicher-Adresse eingetragen? Lief der Nachtlauf (Actions)? |
| Kein Ton | Speicher-Adresse richtig? Public Development URL bei Cloudflare aktiv? |
| Gehörte Folge wird gelöscht | Apps Script in neuer Version bereitgestellt? |
