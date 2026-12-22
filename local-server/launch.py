"""Start with a usable interpreter; install missing translation packages in .venv."""
from pathlib import Path
import argparse
import subprocess
import sys
import urllib.request
import json

ROOT = Path(__file__).resolve().parent


def main():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8765)
    args, _ = parser.parse_known_args()
    health_url = f'http://{args.host}:{args.port}/health'
    # A second double click must not install packages or fail with 'port in use'.
    try:
        with urllib.request.urlopen(health_url, timeout=2) as response:
            data = json.load(response)
            if isinstance(data, dict) and data.get('service') == 'quickmt-en-fa':
                print('Translation server is already running: ' + health_url)
                return 0
    except (OSError, ValueError):
        pass
    python = Path(sys.executable)
    venv_python = ROOT / '.venv' / ('Scripts/python.exe' if sys.platform == 'win32' else 'bin/python')
    if venv_python.is_file():
        python = venv_python
    usable = subprocess.run([str(python), '-c', 'import ctranslate2, sentencepiece, huggingface_hub'], capture_output=True).returncode == 0
    if not usable:
        if not venv_python.is_file():
            subprocess.run([sys.executable, '-m', 'venv', str(ROOT / '.venv')], check=True)
        python = venv_python
        subprocess.run([str(python), '-m', 'pip', 'install', '--disable-pip-version-check',
                        '-r', str(ROOT / 'requirements.txt')], check=True)
    return subprocess.call([str(python), str(ROOT / 'server.py'), '--preload', *sys.argv[1:]], cwd=ROOT)


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except subprocess.CalledProcessError as exc:
        print(f'Setup failed (exit {exc.returncode}). Check Python and the network, then run again.')
        raise SystemExit(exc.returncode)
