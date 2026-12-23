"""Werbung ohne bezahlte KI entfernen (Fest & Flauschig).

Für jeden Feed in data/werbefrei.json liegen höchstens ANZAHL geschnittene
Folgen (MP3, Mono, 64 kbit/s) im Speicher bei Cloudflare: die gerade gehörte
(meldet die App ans Apps Script) und die neuesten. Originale werden nicht
gespeichert.

Eingespielte Spots stehen zwischen zwei deutlichen Pausen (rund 2 s), die es
im geschnittenen Gespräch sonst praktisch nicht gibt. Nur diese Abschnitte
werden auf dem Runner transkribiert und von einem freien Sprachmodell
geprüft. Bisher nur an wenigen Folgen erprobt.

Aufruf:  werbefrei.py pruefen   ist etwas zu tun? (schreibt ff=true/false)
         werbefrei.py           Folgen verarbeiten
"""
import email.utils, hashlib, json, os, re, subprocess, sys, urllib.request
import xml.etree.ElementTree as ET

import r2

STAND = 'data/werbefrei.json'
ANZAHL = 3
SKRIPT = 'index.html'                 # dort steht die Adresse des Apps Scripts
MODELL = 'qwen2.5:7b'
PAUSE = 1.8                          # ab dieser Länge zählt eine Pause
MINDESTENS, HOECHSTENS = 12, 240     # Länge eines Werbeabschnitts in Sekunden
MAX_ANTEIL = 0.12                    # mehr wird nie herausgeschnitten
ITUNES = '{http://www.itunes.com/dtds/podcast-1.0.dtd}'
AUFGABE = """Hier ist ein kurzer Ausschnitt aus einem deutschen Podcast. Ist das
ein eingespielter bezahlter Werbespot, in dem eine Firma ihr eigenes Produkt
oder Angebot anpreist? Gespräche, Witze und Geschichten der Moderatoren sind
keine Werbung, auch wenn Firmen oder Produkte vorkommen.
Antworte nur mit JSON: {"werbespot": true} oder {"werbespot": false}

Ausschnitt:
"""


def stand_lesen():
    with open(STAND, encoding='utf-8') as f:
        return json.load(f)


def sekunden(text):
    try:
        wert = 0
        for teil in (text or '0').split(':'):
            wert = wert * 60 + float(teil)
        return int(wert)
    except ValueError:
        return 0


def neueste(feed):
    req = urllib.request.Request(feed, headers={'User-Agent': 'Mozilla/5.0'})
    with urllib.request.urlopen(req, timeout=120) as r:
        kanal = ET.fromstring(r.read()).find('channel')
    bild = kanal.find(ITUNES + 'image')
    folgen = []
    for x in kanal.findall('item'):
        anhang = x.find('enclosure')
        dauer = sekunden(x.findtext(ITUNES + 'duration'))
        if anhang is None or 0 < dauer < 600:      # Trailer auslassen
            continue
        eigen = x.find(ITUNES + 'image')
        datum = x.findtext('pubDate') or ''
        folgen.append({
            'guid': x.findtext('guid') or anhang.get('url'),
            'title': (x.findtext('title') or '').strip(),
            'pubDate': email.utils.parsedate_to_datetime(datum).isoformat() if datum else '',
            'imageUrl': (eigen if eigen is not None else bild).get('href') if (eigen is not None or bild is not None) else '',
            'quelle': anhang.get('url'),
        })
        if len(folgen) == 20:
            break
    return folgen


def kennung(guid):
    return hashlib.sha1(guid.encode()).hexdigest()[:12]


def gehoert():
    """Kennung der Folge, die gerade gehört wird (oder leer)."""
    try:
        with open(SKRIPT, encoding='utf-8') as f:
            adresse = re.search(r'const PROXY_URL = "([^"]+)"', f.read()).group(1)
        with urllib.request.urlopen(adresse + '?mode=gehoert', timeout=60) as r:
            return str(json.load(r).get('guid') or '')
    except Exception as e:
        print('Gehörte Folge nicht abfragbar:', e)
        return ''


def auswahl(folgen, gespeichert, aktuell):
    """Die Folgen, die im Speicher liegen sollen: zwei neueste, dazu die
    gehörte - ist keine andere in Arbeit, die nächstältere."""
    ziel = folgen[:ANZAHL - 1]
    in_ziel = {f['guid'] for f in ziel}
    extra = next((f for f in [*folgen, *gespeichert] if f['guid'] == aktuell and f['guid'] not in in_ziel), None)
    if extra is None:
        extra = next((f for f in folgen[ANZAHL - 1:]), None)
    return ziel + ([extra] if extra else [])


def speichern(stand):
    with open(STAND, 'w', encoding='utf-8') as f:
        json.dump(stand, f, ensure_ascii=False, indent=2)
        f.write('\n')
    subprocess.run(['git', 'add', STAND], check=True)
    if subprocess.run(['git', 'diff', '--staged', '--quiet']).returncode == 0:
        return
    subprocess.run(['git', 'commit', '-qm', 'Werbefreie Folgen aktualisiert'], check=True)
    for _ in range(3):
        if subprocess.run(['git', 'push', '-q']).returncode == 0:
            return
        subprocess.run(['git', 'pull', '-q', '--rebase', '-X', 'theirs', 'origin', 'main'], check=True)
    raise SystemExit('Konnte den Stand nicht speichern')


def ffmpeg(*args):
    return subprocess.run(['ffmpeg', '-hide_banner', '-nostdin', '-y', *args],
                          check=True, capture_output=True, text=True).stderr


def dauer_und_pausen(pfad):
    aus = ffmpeg('-i', pfad, '-map', '0:a', '-af', f'silencedetect=n=-45dB:d={PAUSE}', '-f', 'null', '-')
    h, m, s = re.search(r'Duration: (\d+):(\d+):([\d.]+)', aus).groups()
    anfang = [float(x) for x in re.findall(r'silence_start: ([\d.]+)', aus)]
    ende = [float(x) for x in re.findall(r'silence_end: ([\d.]+)', aus)]
    return int(h) * 3600 + int(m) * 60 + float(s), [round((a + b) / 2, 2) for a, b in zip(anfang, ende)]


whisper = None


def abschrift(pfad, von, bis):
    global whisper
    if whisper is None:
        from faster_whisper import WhisperModel
        whisper = WhisperModel('large-v3-turbo', device='cpu', compute_type='int8', cpu_threads=os.cpu_count())
    ffmpeg('-ss', str(von), '-to', str(bis), '-i', pfad, '-ac', '1', '-ar', '16000', 'ausschnitt.wav')
    teile, _ = whisper.transcribe('ausschnitt.wav', language='de', vad_filter=True, beam_size=1)
    return ' '.join(t.text.strip() for t in teile)


def ist_werbung(text):
    body = json.dumps({'model': MODELL, 'prompt': AUFGABE + text[:6000], 'stream': False, 'format': 'json',
                       'options': {'temperature': 0, 'num_ctx': 4096, 'num_predict': 50}}).encode()
    req = urllib.request.Request('http://127.0.0.1:11434/api/generate', data=body,
                                 headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=1800) as r:
        antwort = json.loads(r.read())['response']
    try:
        return json.loads(antwort).get('werbespot') is True
    except (ValueError, AttributeError):
        print('  unbrauchbare Antwort:', antwort[:100])
        return False


def schneiden(quelle, ziel, weg):
    behalten, pos = [], 0.0
    for von, bis in sorted(weg):
        if von > pos:
            behalten.append((pos, von))
        pos = max(pos, bis)
    behalten.append((pos, None))
    with open('liste.txt', 'w') as liste:
        for n, (von, bis) in enumerate(behalten):
            ende = [] if bis is None else ['-to', str(bis)]
            ffmpeg('-ss', str(von), *ende, '-i', quelle, '-map', '0:a', '-c', 'copy', f'teil{n}.mp3')
            liste.write(f"file 'teil{n}.mp3'\n")
    ffmpeg('-f', 'concat', '-safe', '0', '-i', 'liste.txt', '-c', 'copy', ziel)


def verarbeiten(folge):
    name = kennung(folge['guid'])
    original, sauber = f'{name}-original.mp3', f'{name}-ohne-werbung.mp3'
    print('Folge:', folge['title'], flush=True)
    req = urllib.request.Request(folge['quelle'], headers={'User-Agent': 'AppleCoreMedia/1.0 (iPhone)'})
    with urllib.request.urlopen(req, timeout=600) as r, open(original, 'wb') as f:
        while block := r.read(1 << 20):
            f.write(block)

    dauer, pausen = dauer_und_pausen(original)
    marken = [0.0, *pausen, round(dauer, 2)]
    weg, werbung = [], []
    for von, bis in zip(marken, marken[1:]):
        if not MINDESTENS <= bis - von <= HOECHSTENS:
            continue
        text = abschrift(original, von, bis)
        treffer = bool(text) and ist_werbung(text)
        print(f'  Kandidat {von:.0f}-{bis:.0f} s: {"Werbung" if treffer else "keine Werbung"}', flush=True)
        if treffer:
            weg.append((von, bis))
            werbung.append({'von': von, 'bis': bis, 'anfang': text[:100]})
    if sum(b - a for a, b in weg) > dauer * MAX_ANTEIL:
        print('  Zu viel erkannt - zur Sicherheit wird nichts geschnitten')
        weg, werbung = [], []

    fertig = f'{name}.mp3'
    if weg:
        schneiden(original, 'geschnitten.mp3', weg)
    quelle = 'geschnitten.mp3' if weg else original
    ffmpeg('-i', quelle, '-map', '0:a', '-ac', '1', '-b:a', '64k', fertig)
    r2.hochladen(fertig, f'f/{fertig}')
    eintrag = {k: folge[k] for k in ('guid', 'title', 'pubDate', 'imageUrl')}
    eintrag.update(duration=int(dauer_und_pausen(fertig)[0]), datei=f'f/{fertig}', werbung=werbung)
    os.remove(original)
    os.remove(fertig)
    return eintrag


def main():
    stand = stand_lesen()
    aktuell = gehoert()
    plan = {}
    for feed, gespeichert in stand['feeds'].items():
        ziel = auswahl(neueste(feed), gespeichert, aktuell)
        da = {e['guid']: e for e in gespeichert if e.get('datei')}
        plan[feed] = (ziel, da)

    if sys.argv[1:] == ['pruefen']:
        neu = any({f['guid'] for f in ziel} != set(da) for ziel, da in plan.values())
        print('ff=' + str(neu).lower())
        with open(os.environ['GITHUB_OUTPUT'], 'a') as f:
            f.write(f'ff={str(neu).lower()}\n')
        return

    for feed, (ziel, da) in plan.items():
        for folge in ziel:
            if folge['guid'] not in da:
                da[folge['guid']] = verarbeiten(folge)
        stand['feeds'][feed] = sorted((da[f['guid']] for f in ziel), key=lambda e: e['pubDate'], reverse=True)
        speichern(stand)
        behalten = {e['datei'] for e in stand['feeds'][feed]}
        for alt in da.values():
            if alt['datei'] not in behalten:
                r2.loeschen(alt['datei'])


if __name__ == '__main__':
    main()
