FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=4040

WORKDIR /app

COPY requirements.txt ./
# Playwright's bundled Node needs libatomic1 to run at all, and `install --with-deps` runs it before it installs
# any system packages, so the slim image must have it first.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir -r requirements.txt \
    && playwright install --with-deps chromium

COPY app.py test_app.py ./
RUN python -m py_compile app.py \
    && python -m unittest -v test_app.py

EXPOSE 4040

CMD ["gunicorn", "--bind", "0.0.0.0:4040", "--workers", "1", "--threads", "4", "--timeout", "180", "app:app"]
