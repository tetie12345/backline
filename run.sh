#!/usr/bin/env bash
# Backline — create venv if needed, install deps, start uvicorn on :8642.
set -euo pipefail
cd "$(dirname "$0")"

PY="${PYTHON:-python3}"

if [ ! -x venv/bin/python ]; then
    echo "[backline] creating venv/ with $PY ..."
    "$PY" -m venv venv
fi

if ! venv/bin/python -c "import fastapi, uvicorn, requests, multipart" >/dev/null 2>&1 \
   || [ ! -x venv/bin/spotdl ]; then
    echo "[backline] installing requirements.txt ..."
    venv/bin/pip install --quiet --upgrade pip
    venv/bin/pip install --quiet -r requirements.txt
fi

# spotdl shells out to ffmpeg — it must be on PATH (it is, on this machine).
exec venv/bin/uvicorn server:app --host "${HOST:-127.0.0.1}" --port "${PORT:-8642}"
