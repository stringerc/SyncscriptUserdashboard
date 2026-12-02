#!/bin/sh
# cortex-computer entrypoint: ttyd shell on :7681 + GUI desktop
# (Xvfb :0 + fluxbox + x11vnc :5900 + noVNC/websockify :6080) + keep-alive.
# docker exec sessions land in /workspace via computer.ts with DISPLAY=:0.
set -e
mkdir -p /home/agent /workspace 2>/dev/null || true

# ttyd serves an interactive shell; -W allows write/exec. Bound to all
# interfaces inside the container — host publish is 127.0.0.1 only.
ttyd -W -p 7681 -t fontSize=14 sh &

# Full desktop (Rakazo "live screen + take control"): virtual X display,
# lightweight WM, VNC server, and websockify serving the noVNC client.
# -ac disables X access control — safe because nothing reaches these
# ports except through the host's 127.0.0.1 publish + authenticated proxy.
if command -v Xvfb >/dev/null 2>&1; then
  Xvfb :0 -screen 0 1280x800x24 -ac &
  sleep 1
  fluxbox >/dev/null 2>&1 &
  x11vnc -display :0 -rfbport 5900 -forever -shared -nopw -quiet &
  if command -v websockify >/dev/null 2>&1; then
    # noVNC static files + WebSocket→VNC bridge on one port.
    websockify --web /usr/share/novnc 6080 localhost:5900 >/dev/null 2>&1 &
  fi
fi

exec sleep infinity
