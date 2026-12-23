"""Kleiner Zugriff auf den Speicher bei Cloudflare (R2) über die aws-Befehle."""
import os, subprocess, urllib.parse

EIMER = 'podcasts'


def _aws(*args):
    teile = urllib.parse.urlsplit(os.environ['R2_ENDPOINT'].strip())
    env = dict(os.environ, AWS_DEFAULT_REGION='auto', AWS_REQUEST_CHECKSUM_CALCULATION='when_required',
               AWS_RESPONSE_CHECKSUM_VALIDATION='when_required')
    subprocess.run(['aws', 's3', *args, '--endpoint-url', f'{teile.scheme}://{teile.netloc}', '--only-show-errors'],
                   check=True, env=env)


def hochladen(datei, schluessel):
    _aws('cp', datei, f's3://{EIMER}/{schluessel}', '--content-type', 'audio/mpeg')


def loeschen(schluessel):
    _aws('rm', f's3://{EIMER}/{schluessel}')
