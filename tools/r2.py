"""Kleiner Zugriff auf den Speicher bei Cloudflare (R2) über die aws-Befehle."""
import os, subprocess, urllib.parse

EIMER = 'podcasts'


def _aws(*args):
    teile = urllib.parse.urlsplit(os.environ['R2_ENDPOINT'].strip())
    env = dict(os.environ, AWS_DEFAULT_REGION='auto', AWS_REQUEST_CHECKSUM_CALCULATION='when_required',
               AWS_RESPONSE_CHECKSUM_VALIDATION='when_required')
    leise = [] if args[0] == 'ls' else ['--only-show-errors']
    return subprocess.run(['aws', 's3', *args, '--endpoint-url', f'{teile.scheme}://{teile.netloc}', *leise],
                          check=True, env=env, capture_output=args[0] == 'ls', text=True).stdout


def hochladen(datei, schluessel):
    _aws('cp', datei, f's3://{EIMER}/{schluessel}', '--content-type', 'audio/mpeg')


def loeschen(schluessel):
    _aws('rm', f's3://{EIMER}/{schluessel}')


def aufraeumen(ordner, *behalten):
    """Alles im Ordner löschen, was nicht behalten werden soll."""
    for zeile in _aws('ls', f's3://{EIMER}/{ordner}').splitlines():
        name = zeile.split()[-1]
        if name not in behalten:
            loeschen(ordner + name)
