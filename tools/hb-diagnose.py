"""Einmalprüfung Handelsblatt: Welche Tonstücke wiederholen sich von Folge zu
Folge (Gong, Jingle), wo sind Pausen, was wird wann gesagt?"""
import collections, os, re, subprocess, sys, urllib.request
import numpy as np

SR, FENSTER, SCHRITT = 8000, 2048, 256
T = SCHRITT / SR


def mmss(s):
    return f'{int(s)//60}:{s % 60:04.1f}'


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


def main():
    xml = urllib.request.urlopen('https://handelsblatt-morningbriefing.podigee.io/feed/mp3').read().decode()
    folgen = []
    for item in re.findall(r'<item[\s\S]*?</item>', xml)[:5]:
        url = re.search(r'<enclosure[^>]*url="([^"]+)"', item).group(1).replace('&amp;', '&')
        datum = re.search(r'<pubDate>(.*?)</pubDate>', item).group(1)
        name = f'hb{len(folgen)}.mp3'
        urllib.request.urlretrieve(url, name)
        roh = subprocess.run(['ffmpeg', '-v', 'error', '-i', name, '-ac', '1', '-ar', str(SR), '-f', 'f32le', '-'],
                             check=True, capture_output=True).stdout
        x = np.frombuffer(roh, np.float32)
        folgen.append((name, datum, len(x) / SR, abdruck(x)))

    from faster_whisper import WhisperModel
    modell = WhisperModel('large-v3-turbo', device='cpu', compute_type='int8', cpu_threads=os.cpu_count())
    for n, (name, datum, dauer, a) in enumerate(folgen):
        print(f'\n===== FOLGE {n}: {datum}, {mmss(dauer)}')
        zahl = sum(wiederholungen(a, b[3]).astype(int) for m, b in enumerate(folgen) if m != n)
        for m in re.finditer(b'\x01+', (zahl >= 2).astype(np.uint8).tobytes()):
            if (m.end() - m.start()) * T >= 1.0:
                print(f'WIEDERHOLT {mmss(m.start()*T)}-{mmss(m.end()*T)} (in bis zu {zahl[m.start():m.end()].max()} anderen)')
        aus = subprocess.run(['ffmpeg', '-hide_banner', '-i', name, '-af', 'silencedetect=n=-35dB:d=0.7', '-f', 'null', '-'],
                             capture_output=True, text=True).stderr
        for s, d in re.findall(r'silence_end: ([\d.]+) \| silence_duration: ([\d.]+)', aus):
            print(f'PAUSE bis {mmss(float(s))} ({float(d):.1f} s)')
        for t in modell.transcribe(name, language='de', vad_filter=True, beam_size=1)[0]:
            print(f'TEXT {mmss(t.start)} {t.text.strip()}', flush=True)


main()
