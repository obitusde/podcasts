"""Kostenlose Ersatzdienste auf dem Runner für tools/analyze.mjs (LOKAL=1).

lokal.py abschrift <audio.mp3>   -> JSON mit Wort-Zeiten (faster-whisper)
lokal.py frage <prompt.txt>      -> Antwort des freien Sprachmodells (Ollama)
"""
import json, os, sys, urllib.request

MODELL = 'qwen2.5:7b'


def abschrift(pfad):
    from faster_whisper import WhisperModel
    modell = WhisperModel('large-v3-turbo', device='cpu', compute_type='int8', cpu_threads=os.cpu_count())
    teile, _ = modell.transcribe(pfad, language='de', vad_filter=True, beam_size=1, word_timestamps=True)
    teile = list(teile)
    return {'words': [{'word': w.word.strip(), 'start': w.start, 'end': w.end} for t in teile for w in t.words or []],
            'segments': [{'start': t.start, 'end': t.end, 'text': t.text.strip()} for t in teile]}


def frage(pfad):
    with open(pfad, encoding='utf-8') as f:
        prompt = f.read()
    body = json.dumps({'model': MODELL, 'prompt': prompt, 'stream': False, 'format': 'json',
                       'options': {'temperature': 0, 'num_ctx': 16384}}).encode()
    req = urllib.request.Request('http://127.0.0.1:11434/api/generate', data=body,
                                 headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=3600) as r:
        return {'choices': [{'message': {'content': json.loads(r.read())['response']}}]}


if __name__ == '__main__':
    print(json.dumps({'abschrift': abschrift, 'frage': frage}[sys.argv[1]](sys.argv[2]), ensure_ascii=False))
