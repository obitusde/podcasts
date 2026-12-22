"""Einmaltest: Werbung aus einer Folge entfernen - ohne bezahlte KI.

PHASE=transkript  Folge zweimal laden, MP3-Rahmen vergleichen (was abweicht,
                  ist dynamisch eingesetzte Werbung), mit Whisper auf dem
                  Runner transkribieren, alles als Release-Anhang ablegen.
PHASE=schneiden   Die abgelegte Originaldatei an den angegebenen Stellen
                  ("von-bis,von-bis" in Sekunden) ohne Neukodierung schneiden.
PHASE=erkennen    Werbung im abgelegten Transkript selbst finden (freies
                  Sprachmodell auf dem Runner, keine bezahlte Schnittstelle).
PHASE=auto        Alles ohne Zutun: laden, transkribieren, erkennen,
                  schneiden. Dateien heissen auto-*.
"""
import difflib, hashlib, json, os, re, subprocess, time, urllib.request
import xml.etree.ElementTree as ET

TAG = 'test-fest-flauschig'
REPO = os.environ['GITHUB_REPOSITORY']
start = time.time()
zeiten = {}


def stoppuhr(name, t0):
    zeiten[name] = round(time.time() - t0)
    print(f'ZEIT {name}: {zeiten[name]} s', flush=True)


def laden(url, ziel, agent):
    req = urllib.request.Request(url, headers={'User-Agent': agent})
    with urllib.request.urlopen(req, timeout=600) as r, open(ziel, 'wb') as f:
        while True:
            block = r.read(1 << 20)
            if not block:
                break
            f.write(block)


def gh(*args):
    subprocess.run(['gh', *args, '--repo', REPO], check=True)


def ablegen(*dateien):
    if subprocess.run(['gh', 'release', 'view', TAG, '--repo', REPO],
                      capture_output=True).returncode != 0:
        gh('release', 'create', TAG, '--title', 'Test Werbeschnitt', '--notes',
           'Einmaltest, kann gelöscht werden.', '--latest=false')
    gh('release', 'upload', TAG, *dateien, '--clobber')


# --- MP3 in Rahmen zerlegen ------------------------------------------------
KBIT1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
KBIT2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
HZ = {3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000]}


def rahmen(pfad):
    d = open(pfad, 'rb').read()
    i, hashes, starts, t = 0, [], [], 0.0
    while i + 4 <= len(d):
        if d[i:i + 3] == b'ID3' and i + 10 <= len(d):
            n = (d[i+6] << 21) | (d[i+7] << 14) | (d[i+8] << 7) | d[i+9]
            i += 10 + n
            continue
        b1, b2 = d[i+1], d[i+2]
        ver, layer = (b1 >> 3) & 3, (b1 >> 1) & 3
        br, sr, pad = b2 >> 4, (b2 >> 2) & 3, (b2 >> 1) & 1
        if d[i] != 0xFF or (b1 & 0xE0) != 0xE0 or ver == 1 or layer != 1 or br in (0, 15) or sr == 3:
            i += 1
            continue
        hz = HZ[ver][sr]
        samples = 1152 if ver == 3 else 576
        laenge = samples // 8 * (KBIT1 if ver == 3 else KBIT2)[br] * 1000 // hz + pad
        hashes.append(hashlib.md5(d[i:i + laenge]).digest())
        starts.append(t)
        t += samples / hz
        i += laenge
    starts.append(t)
    return hashes, starts


def mmss(s):
    return f'{int(s)//60}:{int(s)%60:02d}'


def vergleichen(a, b):
    ha, sa = rahmen(a)
    hb, sb = rahmen(b)
    zeilen = [f'Kopie A: {mmss(sa[-1])}, {os.path.getsize(a)} Bytes',
              f'Kopie B: {mmss(sb[-1])}, {os.path.getsize(b)} Bytes']
    if ha == hb:
        zeilen.append('Beide Kopien sind identisch - kein Unterschied messbar.')
        return zeilen
    sm = difflib.SequenceMatcher(None, ha, hb, autojunk=False)
    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op == 'equal' or max(sa[i2] - sa[i1], sb[j2] - sb[j1]) < 2:
            continue
        zeilen.append(f'Abweichung in A: {sa[i1]:.1f}-{sa[i2]:.1f} s ({mmss(sa[i1])}-{mmss(sa[i2])}), '
                      f'in B: {sb[j1]:.1f}-{sb[j2]:.1f} s')
    return zeilen


def transkript(vor=''):
    feed, titel = os.environ['FEED'], os.environ['TITEL']
    with urllib.request.urlopen(urllib.request.Request(feed, headers={'User-Agent': 'Mozilla/5.0'}), timeout=120) as r:
        items = ET.fromstring(r.read()).findall('.//item')
    treffer = [x for x in items if titel.lower() in (x.findtext('title') or '').lower()]
    if not treffer:
        raise SystemExit('Folge nicht im Feed: ' + titel)
    url = treffer[0].find('enclosure').get('url')
    print('Folge:', treffer[0].findtext('title'))

    t0 = time.time()
    laden(url, vor + 'original.mp3', 'AppleCoreMedia/1.0 (iPhone)')
    stoppuhr('laden', t0)
    t0 = time.time()
    laden(url, vor + 'zweitkopie.mp3', 'Mozilla/5.0 (Linux; Android 14) Podcast')
    bericht = vergleichen(vor + 'original.mp3', vor + 'zweitkopie.mp3')
    print('\n'.join(bericht))
    open(vor + 'vergleich.txt', 'w').write('\n'.join(bericht) + '\n')
    stoppuhr('vergleich', t0)
    ablegen(vor + 'original.mp3', vor + 'vergleich.txt')

    from faster_whisper import WhisperModel
    t0 = time.time()
    modell = WhisperModel('large-v3-turbo', device='cpu', compute_type='int8', cpu_threads=os.cpu_count())
    stoppuhr('modell', t0)
    t0 = time.time()
    segmente, info = modell.transcribe(vor + 'original.mp3', language='de', vad_filter=True,
                                       word_timestamps=True, beam_size=1)
    naechste = 600
    with open(vor + 'transkript.txt', 'w') as f:
        for s in segmente:
            f.write(f'{s.start:.2f}\t{s.end:.2f}\t{s.text.strip()}\n')
            if s.end >= naechste:
                print(f'  {mmss(s.end)} von {mmss(info.duration)} nach {round(time.time() - t0)} s', flush=True)
                naechste += 600
    stoppuhr('transkription', t0)
    zeiten['audio_sekunden'] = round(info.duration)
    zeiten['gesamt'] = round(time.time() - start)
    json.dump(zeiten, open(vor + 'zeiten.json', 'w'))
    ablegen(vor + 'transkript.txt', vor + 'zeiten.json')


def schneide_datei(quelle, ziel, weg):
    behalten, pos = [], 0.0
    for von, bis in sorted(weg):
        if von > pos:
            behalten.append((pos, von))
        pos = max(pos, bis)
    behalten.append((pos, None))
    with open('liste.txt', 'w') as liste:
        for n, (von, bis) in enumerate(behalten):
            ende = [] if bis is None else ['-to', str(bis)]
            subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', str(von), *ende, '-i', quelle,
                            '-map', '0:a', '-c', 'copy', f'teil{n}.mp3'], check=True)
            liste.write(f"file 'teil{n}.mp3'\n")
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', 'liste.txt',
                    '-c', 'copy', ziel], check=True)


def schneiden():
    gh('release', 'download', TAG, '-p', 'original.mp3', '--clobber')
    t0 = time.time()
    weg = [tuple(map(float, x.split('-'))) for x in os.environ['BEREICHE'].split(',')]
    schneide_datei('original.mp3', 'geschnitten.mp3', weg)
    stoppuhr('schneiden', t0)
    ablegen('geschnitten.mp3')


# --- Werbung selbst finden ------------------------------------------------
MODELL = 'qwen2.5:7b'
AUFGABE = """Du bekommst nummerierte Zeilen aus dem Transkript eines deutschen
Unterhaltungspodcasts mit zwei Moderatoren. Zwischendrin kann ein eingespielter
bezahlter Werbespot stehen: Eine Firma preist ihr eigenes Produkt oder Angebot
an und fordert zum Kaufen, Buchen oder Ansehen auf.
KEINE Werbung sind: Gespräche, Witze und Geschichten der Moderatoren, auch wenn
dabei Firmen, Filme, Produkte oder das Wort Werbung vorkommen; Hinweise auf die
eigene Show oder eigene Spendenaktion.
Antworte nur mit JSON: {"werbung": [[erste_zeile, letzte_zeile], ...]}
Wenn kein Werbespot dabei ist: {"werbung": []}

Zeilen:
"""


def zeilen_lesen(pfad):
    zeilen = []
    for l in open(pfad, encoding='utf-8'):
        s, e, t = l.rstrip('\n').split('\t', 2)
        s, e = float(s), float(e)
        if zeilen and e - zeilen[-1][0] <= 9 and s - zeilen[-1][1] < 1.5:
            zeilen[-1][1] = e
            zeilen[-1][2] += ' ' + t
        else:
            zeilen.append([s, e, t])
    return zeilen


def frage_modell(text):
    body = json.dumps({'model': MODELL, 'prompt': AUFGABE + text, 'stream': False, 'format': 'json',
                       'options': {'temperature': 0, 'num_ctx': 4096, 'num_predict': 200}}).encode()
    req = urllib.request.Request('http://127.0.0.1:11434/api/generate', data=body,
                                 headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=1800) as r:
        return json.loads(r.read())['response']


def pausen(pfad):
    aus = subprocess.run(['ffmpeg', '-hide_banner', '-i', pfad, '-map', '0:a', '-af',
                          'silencedetect=n=-45dB:d=0.5', '-f', 'null', '-'],
                         capture_output=True, text=True).stderr
    anfang = [float(x) for x in re.findall(r'silence_start: ([\d.]+)', aus)]
    ende = [float(x) for x in re.findall(r'silence_end: ([\d.]+)', aus)]
    return list(zip(anfang, ende))


def einrasten(t, liste):
    """Auf die längste Pause in 6 s Umkreis, sonst unverändert."""
    nah = [(a, b) for a, b in liste if a - 6 <= t <= b + 6]
    if not nah:
        return t
    a, b = max(nah, key=lambda p: p[1] - p[0])
    return round((a + b) / 2, 2)


def erkennen(vor=''):
    t0 = time.time()
    zeilen = zeilen_lesen(vor + 'transkript.txt')
    treffer = set()
    for von in range(0, len(zeilen), 30):
        teil = zeilen[von:von + 40]
        antwort = frage_modell('\n'.join(f'{von + i}: {z[2]}' for i, z in enumerate(teil)))
        try:
            for a, b in json.loads(antwort).get('werbung', []):
                a, b = max(int(a), von), min(int(b), von + len(teil) - 1)
                treffer.update(range(a, b + 1))
                if a <= b:
                    print(f'  Treffer {mmss(zeilen[a][0])}-{mmss(zeilen[b][1])}', flush=True)
        except (ValueError, TypeError, AttributeError):
            print('  unbrauchbare Antwort:', antwort[:100])
        print(f'  Fenster bis {mmss(teil[-1][1])} nach {round(time.time() - t0)} s', flush=True)
    bloecke = []
    for i in sorted(treffer):
        if bloecke and zeilen[i][0] - zeilen[bloecke[-1][1]][1] < 20:
            bloecke[-1][1] = i
        else:
            bloecke.append([i, i])
    still = pausen(vor + 'original.mp3')
    weg, bericht = [], ['Automatisch erkannte Werbung (Zeiten in der Originaldatei):']
    for a, b in bloecke:
        if not 15 <= zeilen[b][1] - zeilen[a][0] <= 300:
            bericht.append(f'verworfen (Länge): {mmss(zeilen[a][0])}-{mmss(zeilen[b][1])}')
            continue
        von, bis = einrasten(zeilen[a][0], still), einrasten(zeilen[b][1], still)
        weg.append((von, bis))
        bericht.append(f'{mmss(von)} bis {mmss(bis)} ({von}-{bis} s)')
        bericht.append(f'   beginnt: {zeilen[a][2][:120]}')
        bericht.append(f'   endet:   {zeilen[b][2][-120:]}')
    print('\n'.join(bericht))
    open(vor + 'werbung.txt', 'w', encoding='utf-8').write('\n'.join(bericht) + '\n')
    ablegen(vor + 'werbung.txt')
    stoppuhr('erkennen', t0)
    return weg


def auto():
    transkript('auto-')
    weg = erkennen('auto-')
    t0 = time.time()
    if weg:
        schneide_datei('auto-original.mp3', 'auto-geschnitten.mp3', weg)
        ablegen('auto-geschnitten.mp3')
    stoppuhr('schneiden', t0)
    zeiten['gesamt'] = round(time.time() - start)
    json.dump(zeiten, open('auto-zeiten.json', 'w'))
    ablegen('auto-zeiten.json')


def nur_erkennen():
    gh('release', 'download', TAG, '-p', 'original.mp3', '-p', 'transkript.txt', '--clobber')
    erkennen()


{'transkript': transkript, 'schneiden': schneiden, 'erkennen': nur_erkennen, 'auto': auto}[os.environ['PHASE']]()
