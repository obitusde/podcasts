"""Werbung ohne bezahlte KI entfernen (Fest & Flauschig).

Für jeden Feed in data/werbefrei.json liegen höchstens ANZAHL geschnittene
Folgen (MP3, Mono, 64 kbit/s) im Speicher bei Cloudflare: die gerade gehörte
(meldet die App ans Apps Script) und die neuesten. Originale werden nicht
gespeichert.

Werbung wird auf drei Wegen gefunden:
1. Sprache: längere englische oder französische Stellen (die Sendung ist
   deutsch, die eingespielte Werbung für den Runner meist nicht).
2. Vergleich: Die Folge wird mehrmals geladen. Was nicht in jedem Abruf
   vorkommt, ist eingesetzte Werbung.
3. Inhalt: Ein Sprachmodell bei OpenRouter liest die ganze Abschrift und
   markiert Werbung jeder Art (auch von den Moderatoren gesprochene).
   Nur Text geht dorthin; Schlüssel: OPENROUTER_API_KEY.
Keiner der Wege ist lückenlos.

Aufruf:  werbefrei.py pruefen   ist etwas zu tun? (schreibt ff=true/false)
         werbefrei.py           Folgen verarbeiten
"""
import difflib, email.utils, hashlib, json, os, re, subprocess, sys, time, urllib.request
import xml.etree.ElementTree as ET

import r2

STAND = 'data/werbefrei.json'
ANZAHL = 3
SKRIPT = 'index.html'                 # dort steht die Adresse des Apps Scripts
REGEL = 3                            # höher = vorhandene Folgen neu schneiden
MAX_ANTEIL = 0.15                    # mehr wird nie herausgeschnitten
KI_AB = 240                          # davor liegt das Titellied: Modell zählt nicht
MAX_BLOCK = 360                      # längere Werbeblöcke vom Modell sind Unsinn
KI = 'https://openrouter.ai/api/v1'
KI_MODELLE = ('google/gemini-3.1-flash-lite', 'google/gemini-3.5-flash')  # erstes verfügbares
ITUNES = '{http://www.itunes.com/dtds/podcast-1.0.dtd}'
AUFGABE = """Du bekommst die vollständige Abschrift einer Folge eines deutschen
Unterhaltungs-Podcasts, eine Zeile je Satz im Format Nummer|Text. Finde alle
Stellen mit bezahlter Werbung, damit sie herausgeschnitten werden können.

Werbung ist:
- eingespielte Werbespots, in jeder Sprache
- von den Moderatoren gesprochene oder gespielte Werbung für einen Sponsor
  (Produkt, Tarif, Angebot, Internetadresse), auch wenn sie witzig verpackt ist
- die Ankündigung der Werbung davor ("jetzt kommt Werbung") samt Geplänkel,
  das nur von dieser Werbung handelt, und die Abmoderation danach

Keine Werbung ist:
- Gespräche, Witze und Geschichten, in denen Firmen oder Produkte vorkommen
- Scherze über Werbung ohne Sponsor
- Hinweise auf eigene Auftritte und die eigene Sendung, Spendenaufrufe
- Titellied und Begrüßung

Schau dir jeden Block vom ersten bis zum letzten Satz an, auch Kleingedrucktes
am Ende eines Spots gehört dazu. Antworte nur mit JSON:
{"werbung": [{"von": erste Zeilennummer, "bis": letzte Zeilennummer,
"was": "wofür geworben wird"}]}

Abschrift:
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


def laenge_von(pfad):
    aus = ffmpeg('-i', pfad, '-map', '0:a', '-f', 'null', '-')
    h, m, s = re.search(r'Duration: (\d+):(\d+):([\d.]+)', aus).groups()
    return int(h) * 3600 + int(m) * 60 + float(s)


whisper = None


AGENTEN = ('AppleCoreMedia/1.0 (iPhone)', 'Mozilla/5.0 (Linux; Android 14) Podcast', 'Python-urllib/3.12')
WOERTER = {
    'de': set('der die das und an ich ist nicht ein eine du wir ihr mit für auf zu den dem es so aber auch noch wie was hat habe sind ja nein dann mal'.split()),
    'en': set('the and you your with for is to of it that this on we our from now get at be are can today more all or by'.split()),
    'fr': set('le la les et vous votre des une est pour avec dans que qui sur plus ce nous du au chez'.split()),
}


def holen(url, ziel, agent):
    req = urllib.request.Request(url, headers={'User-Agent': agent})
    with urllib.request.urlopen(req, timeout=600) as r, open(ziel, 'wb') as f:
        while block := r.read(1 << 20):
            f.write(block)


def abschrift(pfad):
    """Ganze Folge: [(Anfang, Ende, Text)], jede Stelle in ihrer Sprache."""
    global whisper
    if whisper is None:
        from faster_whisper import WhisperModel
        whisper = WhisperModel('large-v3-turbo', device='cpu', compute_type='int8', cpu_threads=os.cpu_count())
    teile, _ = whisper.transcribe(pfad, multilingual=True, vad_filter=True, beam_size=1,
                                  word_timestamps=True, condition_on_previous_text=False)
    zeilen = []
    for t in teile:
        # an Satzenden teilen, damit Sprachwechsel eine eigene Zeile bekommen
        satz = []
        for w in t.words or []:
            satz.append(w)
            if w.word.strip()[-1:] in '.?!' or w is t.words[-1]:
                zeilen.append((satz[0].start, satz[-1].end, ''.join(x.word for x in satz).strip()))
                satz = []
    return zeilen


def sprache(text):
    """'de', 'fremd' oder None (nicht erkennbar)."""
    woerter = re.findall(r"[a-zäöüßàâçéèêëîïôûù']+", text.lower())
    zahl = {s: sum(w in liste for w in woerter) for s, liste in WOERTER.items()}
    fremd = max(zahl['en'], zahl['fr'])
    if fremd > zahl['de'] and fremd >= 1 and (fremd >= 2 or len(woerter) <= 6):
        return 'fremd'
    return 'de' if zahl['de'] > 0 else None


def fremdsprachig(zeilen, dauer):
    """Längere englische/französische Strecken: [(von, bis)]."""
    bereiche, lauf = [], []

    def ende_lauf(naechste):
        if not lauf:
            return
        von, bis = zeilen[lauf[0]][0], zeilen[lauf[-1]][1]
        sicher = sum(sprache(zeilen[i][2]) == 'fremd' for i in lauf)
        if bis - von >= 15 and sicher >= 3:
            vorher = zeilen[lauf[0] - 1][1] if lauf[0] else 0.0
            nachher = zeilen[naechste][0] if naechste is not None else dauer
            von = 0.0 if vorher == 0.0 and von < 10 else max(vorher, von - 0.5)
            bereiche.append((von, min(nachher, bis + 0.8)))
        lauf.clear()

    for i, (_, _, text) in enumerate(zeilen):
        art = sprache(text)
        if art == 'fremd' or (art is None and lauf):
            lauf.append(i)
        else:
            while lauf and sprache(zeilen[lauf[-1]][2]) != 'fremd':
                lauf.pop()
            ende_lauf(i)
    ende_lauf(None)
    return bereiche


KBIT1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
KBIT2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
HZ = {3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000]}


def rahmen(pfad):
    """MP3 in Rahmen zerlegen: (Prüfsumme je Rahmen, Startzeiten)."""
    d = open(pfad, 'rb').read()
    i, summen, starts, t = 0, [], [], 0.0
    while i + 4 <= len(d):
        if d[i:i + 3] == b'ID3' and i + 10 <= len(d):
            i += 10 + ((d[i+6] << 21) | (d[i+7] << 14) | (d[i+8] << 7) | d[i+9])
            continue
        b1, b2 = d[i+1], d[i+2]
        ver, layer = (b1 >> 3) & 3, (b1 >> 1) & 3
        br, sr, pad = b2 >> 4, (b2 >> 2) & 3, (b2 >> 1) & 1
        if d[i] != 0xFF or (b1 & 0xE0) != 0xE0 or ver == 1 or layer != 1 or br in (0, 15) or sr == 3:
            i += 1
            continue
        hz, samples = HZ[ver][sr], 1152 if ver == 3 else 576
        laenge = samples // 8 * (KBIT1 if ver == 3 else KBIT2)[br] * 1000 // hz + pad
        summen.append(hashlib.md5(d[i:i + laenge]).digest())
        starts.append(t)
        t += samples / hz
        i += laenge
    starts.append(t)
    return summen, starts


def abweichungen(a, b):
    """Stücke ab 5 s, die in Datei a stehen, aber nicht in b."""
    ha, sa = rahmen(a)
    hb, _ = rahmen(b)
    if ha == hb:
        return []
    return [(sa[i1], sa[i2]) for op, i1, i2, _, _ in difflib.SequenceMatcher(None, ha, hb, autojunk=False).get_opcodes()
            if op != 'equal' and sa[i2] - sa[i1] >= 5]


def vereinen(bereiche):
    zusammen = []
    for von, bis, grund in sorted(bereiche):
        if zusammen and von - zusammen[-1][1] < 8:
            zusammen[-1][1] = max(zusammen[-1][1], bis)
            zusammen[-1][2].add(grund)
        else:
            zusammen.append([von, bis, {grund}])
    return zusammen


def uhr(s):
    return f'{int(s) // 60}:{int(s) % 60:02d}'


def ki_fragen(pfad, daten=None):
    kopf = {'Authorization': 'Bearer ' + os.environ['OPENROUTER_API_KEY'], 'Content-Type': 'application/json'}
    for versuch in range(3):
        try:
            req = urllib.request.Request(KI + pfad, headers=kopf,
                                         data=None if daten is None else json.dumps(daten).encode())
            with urllib.request.urlopen(req, timeout=600) as r:
                return json.load(r)
        except Exception:
            if versuch == 2:
                raise
            time.sleep(20)


def ki_bloecke(zeilen):
    """Werbeblöcke laut Sprachmodell: [(erste Zeile, letzte Zeile, was)]."""
    da = {m['id'] for m in ki_fragen('/models')['data']}
    modell = next((m for m in KI_MODELLE if m in da), KI_MODELLE[0])
    text = '\n'.join(f'{i}|{t}' for i, (_, _, t) in enumerate(zeilen))
    antwort = ki_fragen('/chat/completions', {'model': modell, 'temperature': 0, 'usage': {'include': True},
                                              'messages': [{'role': 'user', 'content': AUFGABE + text}]})
    inhalt = antwort['choices'][0]['message']['content']
    print(f"  Modell {modell}, Verbrauch {json.dumps(antwort.get('usage', {}))}", flush=True)
    bloecke = json.loads(re.search(r'\{.*\}', inhalt, re.S).group(0))['werbung']
    return [(int(b['von']), int(b['bis']), str(b.get('was', ''))) for b in bloecke
            if 0 <= int(b['von']) <= int(b['bis']) < len(zeilen)]


def ki_werbung(zeilen, dauer):
    """Die Blöcke des Modells als Zeiten: [(von, bis, 'KI')]."""
    funde = []
    for i, j, was in ki_bloecke(zeilen):
        von = 0.0 if i == 0 else max(zeilen[i - 1][1], zeilen[i][0] - 0.5)
        bis = min(zeilen[j + 1][0] if j + 1 < len(zeilen) else dauer, zeilen[j][1] + 0.8)
        print(f'  KI: {uhr(von)}-{uhr(bis)} {was}', flush=True)
        if von < KI_AB:
            print('  nicht geschnitten: am Anfang entscheiden nur Sprache und Vergleich')
            continue
        if bis - von > MAX_BLOCK:
            print('::warning::Block zu lang - wird nicht geschnitten')
            continue
        funde.append((von, bis, 'KI'))
    return funde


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
    print('Folge:', folge['title'], flush=True)
    dateien = [f'{name}-{n}.mp3' for n in range(len(AGENTEN))]
    for datei, agent in zip(dateien, AGENTEN):
        holen(folge['quelle'], datei, agent)
    original = dateien[0]

    dauer = laenge_von(original)
    zeilen = abschrift(original)
    funde = [(a, b, 'Sprache') for a, b in fremdsprachig(zeilen, dauer)]
    for andere in dateien[1:]:
        funde += [(a, b, 'Vergleich') for a, b in abweichungen(original, andere)]
    try:
        ki = ki_werbung(zeilen, dauer)
    except Exception as e:
        print('::warning::Sprachmodell nicht erreichbar, Folge nur mit Sprache und Vergleich geschnitten:', e)
        ki = []

    weg = vereinen(funde + ki)
    if sum(b - a for a, b, _ in weg) > dauer * MAX_ANTEIL:
        print('::warning::Zu viel erkannt - Funde des Sprachmodells werden verworfen')
        weg = vereinen(funde)
    if sum(b - a for a, b, _ in weg) > dauer * MAX_ANTEIL:
        print('::warning::Zu viel erkannt - zur Sicherheit wird nichts geschnitten')
        weg = []
    if weg and weg[0][0] < 3:      # sonst bleibt das erste Wort eines Spots stehen
        weg[0][0] = 0.0

    werbung, entfernt = [], 0.0
    for von, bis, gruende in weg:
        text = ' '.join(t for a, b, t in zeilen if von <= (a + b) / 2 <= bis)
        werbung.append({'von': round(von, 2), 'bis': round(bis, 2), 'stelle': round(von - entfernt, 2),
                        'gruende': sorted(gruende), 'anfang': text[:100], 'ende': text[-100:]})
        entfernt += bis - von
    bericht(zeilen, weg, werbung)

    if weg:
        schneiden(original, 'geschnitten.mp3', [(a, b) for a, b, _ in weg])
    quelle = 'geschnitten.mp3' if weg else original
    fertig = f'{name}-r{REGEL}.mp3'
    ffmpeg('-i', quelle, '-map', '0:a', '-ac', '1', '-b:a', '64k', fertig)
    r2.hochladen(fertig, f'f/{fertig}')
    eintrag = {k: folge[k] for k in ('guid', 'title', 'pubDate', 'imageUrl')}
    eintrag.update(duration=int(laenge_von(fertig)), datei=f'f/{fertig}', regel=REGEL, werbung=werbung)
    for datei in [*dateien, fertig]:
        os.remove(datei)
    return eintrag


def bericht(zeilen, weg, werbung):
    """Zum Nachprüfen ins Protokoll: Schnitte und die ganze Abschrift."""
    for w in werbung:
        print(f"SCHNITT {uhr(w['von'])}-{uhr(w['bis'])} ({w['bis'] - w['von']:.0f} s, in der fertigen Datei bei "
              f"{uhr(w['stelle'])}) {'+'.join(w['gruende'])} | {w['anfang'][:70]} ... {w['ende'][-70:]}")
    for a, b, text in zeilen:
        raus = any(v <= (a + b) / 2 <= e for v, e, _ in weg)
        print(f"ZEILE {'WEG ' if raus else 'BLEIBT '}{uhr(a)} {text}")


def main():
    stand = stand_lesen()
    aktuell = gehoert()
    plan = {}
    for feed, gespeichert in stand['feeds'].items():
        ziel = auswahl(neueste(feed), gespeichert, aktuell)
        da = {e['guid']: e for e in gespeichert if e.get('datei') and e.get('regel') == REGEL}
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
        r2.aufraeumen('f/', *(e['datei'][2:] for e in stand['feeds'][feed]))


if __name__ == '__main__':
    main()
