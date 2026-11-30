# FoxProfile Antidetect (Camoufox) + Virtual Display (Xvfb) + Remote Login via noVNC
FROM python:3.12-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1
ENV DISPLAY=:99
ENV TZ=Asia/Ho_Chi_Minh

# System deps for Firefox/Camoufox + Xvfb + x11vnc + noVNC (remote manual FB login)
RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb x11vnc fluxbox novnc websockify \
    libgtk-3-0 libdbus-glib-1-2 libxt6 libx11-xcb1 libasound2t64 \
    libnss3 libnspr4 libgbm1 libxcomposite1 libxdamage1 libxfixes3 \
    libxrandr2 libpango-1.0-0 libcairo2 libatk1.0-0 libatk-bridge2.0-0 \
    fonts-noto fonts-noto-core ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt \
    && python -m camoufox fetch

COPY src ./src
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
    && chmod +x /usr/local/bin/docker-entrypoint.sh

EXPOSE 8010 6080

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
