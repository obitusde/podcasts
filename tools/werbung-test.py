"""Einmaltest: Werbung aus einer Folge entfernen - ohne bezahlte KI.

PHASE=transkript  Folge zweimal laden, MP3-Rahmen vergleichen (was abweicht,
                  ist dynamisch eingesetzte Werbung), mit Whisper auf dem
                  Runner transkribieren, alles als Release-Anhang ablegen.
PHASE=schneiden   Die abgelegte Originaldatei an den angegebenen Stellen
                  ("von-bis,von-bis" in Sekunden) ohne Neukodierung schneiden.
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


def transkript():
    feed, titel = os.environ['FEED'], os.environ['TITEL']
    with urllib.request.urlopen(urllib.request.Request(feed, headers={'User-Agent': 'Mozilla/5.0'}), timeout=120) as r:
        items = ET.fromstring(r.read()).findall('.//item')
    treffer = [x for x in items if titel.lower() in (x.findtext('title') or '').lower()]
    if not treffer:
        raise SystemExit('Folge nicht im Feed: ' + titel)
    url = treffer[0].find('enclosure').get('url')
    print('Folge:', treffer[0].findtext('title'))

    t0 = time.time()
    laden(url, 'original.mp3', 'AppleCoreMedia/1.0 (iPhone)')
    stoppuhr('laden', t0)
    t0 = time.time()
    laden(url, 'zweitkopie.mp3', 'Mozilla/5.0 (Linux; Android 14) Podcast')
    bericht = vergleichen('original.mp3', 'zweitkopie.mp3')
    print('\n'.join(bericht))
    open('vergleich.txt', 'w').write('\n'.join(bericht) + '\n')
    stoppuhr('vergleich', t0)
    ablegen('original.mp3', 'vergleich.txt')

    from faster_whisper import WhisperModel
    t0 = time.time()
    modell = WhisperModel('large-v3-turbo', device='cpu', compute_type='int8', cpu_threads=os.cpu_count())
    stoppuhr('modell', t0)
    t0 = time.time()
    segmente, info = modell.transcribe('original.mp3', language='de', vad_filter=True,
                                       word_timestamps=True, beam_size=1)
    naechste = 600
    with open('transkript.txt', 'w') as f:
        for s in segmente:
            f.write(f'{s.start:.2f}\t{s.end:.2f}\t{s.text.strip()}\n')
            if s.end >= naechste:
                print(f'  {mmss(s.end)} von {mmss(info.duration)} nach {round(time.time() - t0)} s', flush=True)
                naechste += 600
    stoppuhr('transkription', t0)
    zeiten['audio_sekunden'] = round(info.duration)
    zeiten['gesamt'] = round(time.time() - start)
    json.dump(zeiten, open('zeiten.json', 'w'))
    ablegen('transkript.txt', 'zeiten.json')


def schneiden():
    gh('release', 'download', TAG, '-p', 'original.mp3', '--clobber')
    t0 = time.time()
    weg = sorted(tuple(map(float, x.split('-'))) for x in os.environ['BEREICHE'].split(','))
    behalten, pos = [], 0.0
    for von, bis in weg:
        if von > pos:
            behalten.append((pos, von))
        pos = max(pos, bis)
    behalten.append((pos, None))
    with open('liste.txt', 'w') as liste:
        for n, (von, bis) in enumerate(behalten):
            ende = [] if bis is None else ['-to', str(bis)]
            subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', str(von), *ende, '-i', 'original.mp3',
                            '-map', '0:a', '-c', 'copy', f'teil{n}.mp3'], check=True)
            liste.write(f"file 'teil{n}.mp3'\n")
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', 'liste.txt',
                    '-c', 'copy', 'geschnitten.mp3'], check=True)
    stoppuhr('schneiden', t0)
    ablegen('geschnitten.mp3')


transkript() if os.environ['PHASE'] == 'transkript' else schneiden()
