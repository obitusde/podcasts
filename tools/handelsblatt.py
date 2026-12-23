"""Handelsblatt Morning Briefing: ohne Werbung, mit Sprungmarken, ohne bezahlte KI.

Ablauf (nachts, siehe ABLAUF.md):
1. Die neueste Folge mit einem schlichten Programm-Abruf laden - so liefert
   der Anbieter sie ohne Werbung (geschnitten wird nichts). Ist sie deutlich
   länger als im Feed angegeben, steckt doch Werbung drin: Hinweis im Titel.
2. Sprungmarken: Vor jedem Thema klingt derselbe 2-Sekunden-Gong. Er wird
   gefunden, weil er auch in den vorigen Folgen vorkommt. Als Titel dient,
   was direkt danach gesagt wird. Das erste Thema nach der Übersicht hat
   keinen Gong - dort gilt die längste Sprechpause.
3. Als MP3 (Mono, 64 kbit/s) zu Cloudflare; nur die neueste Folge bleibt.
4. Eintrag in data/analysis.json - den liest die App.

Aufruf:  handelsblatt.py pruefen   neue Folge? (schreibt hb=true/false)
         handelsblatt.py           verarbeiten
"""
import collections, datetime, email.utils, hashlib, html, json, os, re, subprocess, sys, urllib.request

import r2

PODCAST_ID = 'handelsblatt'
STAND = 'data/analysis.json'
SR, FENSTER, SCHRITT = 8000, 2048, 256
T = SCHRITT / SR


def konfiguration():
    with open('data/config.json', encoding='utf-8') as f:
        return next(p for p in json.load(f)['podcasts'] if p['id'] == PODCAST_ID)


def holen(url):
    with urllib.request.urlopen(url, timeout=300) as r:
        return r.read()


def feld(item, name):
    m = re.search(rf'<{name}[^>]*>([\s\S]*?)</{name}>', item)
    return html.unescape(re.sub(r'<!\[CDATA\[|\]\]>', '', m.group(1)).strip()) if m else ''


def folgen(feed):
    liste = []
    for item in re.findall(r'<item[\s\S]*?</item>', holen(feed).decode())[:4]:
        url = html.unescape(re.search(r'<enclosure[^>]*url="([^"]+)"', item).group(1))
        dauer = 0
        for teil in (feld(item, 'itunes:duration') or '0').split(':'):
            dauer = dauer * 60 + int(float(teil))
        liste.append({'guid': feld(item, 'guid') or url, 'title': feld(item, 'title'),
                      'pubDate': feld(item, 'pubDate'), 'url': url, 'dauer': dauer})
    return liste


def stand_lesen():
    with open(STAND, encoding='utf-8') as f:
        return json.load(f)


def fertig(stand, guid):
    eintrag = stand['episodes'].get(guid) or {}
    return str((eintrag.get('clean') or {}).get('url', '')).startswith('r2:h/')


def ton(pfad):
    global np    # erst hier: 'pruefen' läuft ohne numpy
    import numpy as np
    roh = subprocess.run(['ffmpeg', '-v', 'error', '-i', pfad, '-ac', '1', '-ar', str(SR), '-f', 'f32le', '-'],
                         check=True, capture_output=True).stdout
    return np.frombuffer(roh, np.float32)


def abdruck(x):
    """32 Bit je Schritt: Vorzeichen der Energieänderung über Band und Zeit."""
    w = np.hanning(FENSTER).astype(np.float32)
    n = (len(x) - FENSTER) // SCHRITT
    grenzen = np.unique(np.geomspace(300 / SR * FENSTER, 3000 / SR * FENSTER, 34).astype(int))
    e = np.empty((n, len(grenzen) - 1), np.float32)
    laut = np.empty(n)
    for i in range(n):
        s = x[i * SCHRITT:i * SCHRITT + FENSTER]
        p = np.abs(np.fft.rfft(s * w)) ** 2
        e[i] = np.add.reduceat(p, grenzen)[:-1]
        laut[i] = np.sqrt(np.mean(s ** 2))
    d = np.diff(e, axis=1)
    bits = (d[1:] - d[:-1]) > 0
    return bits, laut[1:] > 0.005


def wiederholungen(a, b, mindestens=1.2):
    """Abschnitte von a, die (verschoben) auch in b vorkommen."""
    (ba, la), (bb, lb) = a, b
    gew = 1 << np.arange(16)
    k = min(16, ba.shape[1] // 2)
    stimmen = collections.Counter()
    for teil in (slice(0, k), slice(k, 2 * k)):
        index = collections.defaultdict(list)
        for j, h in enumerate(bb[:, teil] @ gew[:k]):
            if lb[j]:
                index[h].append(j)
        for i, h in enumerate(ba[:, teil] @ gew[:k]):
            treffer = index.get(h, ())
            if la[i] and len(treffer) < 50:
                for j in treffer:
                    stimmen[j - i] += 1
    gefunden = np.zeros(len(ba), bool)
    glatt = np.ones(int(1.0 / T)) * T
    for versatz, _ in stimmen.most_common(300):
        i0, i1 = max(0, -versatz), min(len(ba), len(bb) - versatz)
        if i1 - i0 < len(glatt):
            continue
        fehler = (ba[i0:i1] != bb[i0 + versatz:i1 + versatz]).mean(axis=1)
        fehler[~la[i0:i1]] = 0.5
        gut = np.convolve(fehler, glatt, 'same') < 0.30
        for m in re.finditer(b'\x01+', gut.astype(np.uint8).tobytes()):
            if (m.end() - m.start()) * T >= mindestens:
                gefunden[i0 + m.start():i0 + m.end()] = True
    return gefunden


def gongs(anzahl):
    """(Anfang, Ende) der Gongs: kurze Stücke nach dem Vorspann, die in
    mindestens zwei anderen Folgen auch vorkommen."""
    return [(a * T, e * T) for a, e in
            ((m.start(), m.end()) for m in re.finditer(b'\x01+', (anzahl >= 2).astype('uint8').tobytes()))
            if a * T > 40 and 1.0 <= (e - a) * T <= 6]


def erstes_thema(pfad):
    """Ende der längsten Sprechpause zwischen Sekunde 28 und 46 (bei Gleich-
    stand die spätere) - dort endet die Übersicht."""
    aus = subprocess.run(['ffmpeg', '-hide_banner', '-i', pfad, '-af', 'silencedetect=n=-35dB:d=0.6', '-f', 'null', '-'],
                         check=True, capture_output=True, text=True).stderr
    pausen = [(round(float(d), 1), float(e)) for e, d in
              re.findall(r'silence_end: ([\d.]+) \| silence_duration: ([\d.]+)', aus) if 28 <= float(e) <= 46]
    return max(pausen)[1] if pausen else None


whisper = None


def ueberschrift(pfad, ab):
    """Die ersten Wörter ab dieser Stelle, bis zur nächsten Atempause."""
    global whisper
    if whisper is None:
        from faster_whisper import WhisperModel
        whisper = WhisperModel('large-v3-turbo', device='cpu', compute_type='int8', cpu_threads=os.cpu_count())
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', str(ab), '-t', '9', '-i', pfad, '-ac', '1', '-ar', '16000',
                    'ausschnitt.wav'], check=True)
    teile, _ = whisper.transcribe('ausschnitt.wav', language='de', beam_size=1, word_timestamps=True)
    woerter = [w for t in teile for w in t.words or []]
    return kurztitel([(w.word.strip(), w.start, w.end) for w in woerter])


def kurztitel(woerter):
    titel = []
    for i, (wort, start, ende) in enumerate(woerter):
        titel.append(wort)
        naechstes = woerter[i + 1][1] if i + 1 < len(woerter) else None
        if wort[-1:] in '.?!' or (naechstes is not None and naechstes - ende >= 0.35):
            break
        if len(titel) == 8:
            return ' '.join(titel) + ' …'
    return ' '.join(titel).rstrip('.,:')


def main():
    podcast = konfiguration()
    liste = folgen(podcast['feed'])
    neu, stand = liste[0], stand_lesen()
    if sys.argv[1:] == ['pruefen']:
        wert = str(not fertig(stand, neu['guid'])).lower()
        print('hb=' + wert)
        with open(os.environ['GITHUB_OUTPUT'], 'a') as f:
            f.write(f'hb={wert}\n')
        return

    for i, folge in enumerate(liste):
        with open(f'hb{i}.mp3', 'wb') as f:
            f.write(holen(folge['url']))
    haupt = abdruck(ton('hb0.mp3'))
    dauer = len(ton('hb0.mp3')) / SR
    treffer = sum(wiederholungen(haupt, abdruck(ton(f'hb{i}.mp3'))).astype(int) for i in range(1, len(liste)))

    marken = [{'start': 0, 'title': 'Übersicht'}]
    anfaenge = gongs(treffer)
    erstes = erstes_thema('hb0.mp3')
    if erstes and (not anfaenge or erstes < anfaenge[0][0] - 10):
        marken.append({'start': round(erstes - 0.3, 2), 'title': ueberschrift('hb0.mp3', erstes - 0.2) or 'Erstes Thema'})
    for n, (von, bis) in enumerate(anfaenge):
        titel = ueberschrift('hb0.mp3', bis) or f'Thema {len(marken)}'
        if n == len(anfaenge) - 1 and von > dauer * 0.7:
            titel = 'Zum Schluss: ' + titel
        marken.append({'start': round(von, 2), 'title': titel})
    for m in marken:
        print(f"  {int(m['start']) // 60}:{int(m['start']) % 60:02d}  {m['title']}")

    werbung = neu['dauer'] > 0 and dauer > neu['dauer'] + 20
    if werbung:
        print(f"::warning::Folge ist {dauer - neu['dauer']:.0f} s länger als im Feed - vermutlich mit Werbung")
    name = hashlib.sha1(neu['guid'].encode()).hexdigest()[:12] + '.mp3'
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', 'hb0.mp3', '-map', '0:a', '-ac', '1', '-b:a', '64k', name], check=True)
    r2.hochladen(name, f'h/{name}')

    stand['episodes'][neu['guid']] = {
        'podcastId': PODCAST_ID, 'podcast': podcast['name'],
        'title': neu['title'] + (' (mit Werbung!)' if werbung else ''),
        'pubDate': neu['pubDate'], 'audioUrl': neu['url'],
        'clean': {'url': f'r2:h/{name}', 'file': name, 'durationSeconds': int(dauer), 'chapters': marken},
        'feedDurationSeconds': neu['dauer'] or None, 'adRanges': [], 'chapters': marken,
        'durationSeconds': int(dauer), 'model': 'gong',
        'detectedAt': datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z')}
    # Ältere Handelsblatt-Einträge verlieren ihre Datei.
    for guid, e in stand['episodes'].items():
        if guid != neu['guid'] and e.get('podcastId') == PODCAST_ID:
            e['clean'] = None
    stand['updatedAt'] = stand['episodes'][neu['guid']]['detectedAt']
    with open(STAND, 'w', encoding='utf-8') as f:
        json.dump(stand, f, ensure_ascii=False, indent=2)
        f.write('\n')
    r2.aufraeumen('h/', name)
    for datei in [name, 'ausschnitt.wav', *(f'hb{i}.mp3' for i in range(len(liste)))]:
        if os.path.exists(datei):
            os.remove(datei)


if __name__ == '__main__':
    main()
