#!/usr/bin/env bash
set -euo pipefail

export DISPLAY="${DISPLAY:-:99}"
VNC_PORT="${VNC_PORT:-5900}"
NOVNC_PORT="${NOVNC_PORT:-6080}"
FOX_PORT="${FOXPROFILE_PORT:-8010}"

# 1. Clean stale X11 lock on container restart, then start virtual X11 display at Full HD (1920x1080)
DISPLAY_NUM="${DISPLAY#:}"
rm -f "/tmp/.X${DISPLAY_NUM}-lock" "/tmp/.X11-unix/X${DISPLAY_NUM}"
Xvfb "$DISPLAY" -screen 0 1920x1080x24 -ac +extension GLX +render -noreset &
sleep 1

# 2. Lightweight window manager for interactive FB login / checkpoint solving
fluxbox >/dev/null 2>&1 &

# 3. Start x11vnc (password-protected when VNC_PASSWORD is set) + noVNC web bridge on :6080
if [ -n "${VNC_PASSWORD:-}" ]; then
  mkdir -p /root/.vnc
  x11vnc -storepasswd "$VNC_PASSWORD" /root/.vnc/passwd >/dev/null 2>&1
  x11vnc -display "$DISPLAY" -rfbport "$VNC_PORT" -rfbauth /root/.vnc/passwd -forever -shared >/dev/null 2>&1 &
else
  x11vnc -display "$DISPLAY" -rfbport "$VNC_PORT" -forever -shared -nopw >/dev/null 2>&1 &
fi

cat >/usr/share/novnc/index.html <<'EOF'
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="refresh" content="0; url=vnc.html?autoconnect=true&amp;resize=scale" />
  <title>CAHY Browser Screen</title>
  <script>
    var q = window.location.search;
    window.location.replace('vnc.html' + (q && q.length > 1 ? q : '?autoconnect=true&resize=scale'));
  </script>
</head>
<body>
  <p>Redirecting to <a href="vnc.html?autoconnect=true&amp;resize=scale">noVNC</a>...</p>
</body>
</html>
EOF

websockify --web=/usr/share/novnc/ "$NOVNC_PORT" "127.0.0.1:${VNC_PORT}" >/dev/null 2>&1 &

echo "[FoxProfile] Virtual display $DISPLAY + noVNC on :$NOVNC_PORT ready"
exec python -m src.server --host 0.0.0.0 --port "$FOX_PORT" --headed
