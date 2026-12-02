# cortex-computer — per-agent sandbox image (Rakazo-style bot computers).
# node:22-alpine base + ttyd web terminal + full GUI desktop
# (Xvfb + fluxbox + x11vnc + noVNC + chromium + xdotool + scrot) +
# common tooling. Runs capped (512MB/0.5cpu, cap-drop ALL,
# no-new-privileges) by computer.ts.
FROM node:22-alpine

RUN apk add --no-cache curl git python3 py3-pip sqlite \
    xvfb x11vnc novnc websockify fluxbox \
    xdotool scrot chromium fontconfig ttf-dejavu

ENV DISPLAY=:0

# ttyd static binary — web terminal for take-control. Multi-arch.
ARG TARGETARCH
RUN set -eux; \
    case "$TARGETARCH" in \
      amd64)  asset=ttyd.x86_64 ;; \
      arm64)  asset=ttyd.aarch64 ;; \
      *) echo "unsupported arch: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/tsl0922/ttyd/releases/download/1.7.7/${asset}" \
      -o /usr/local/bin/ttyd && chmod +x /usr/local/bin/ttyd

COPY start-computer.sh /usr/local/bin/start-computer.sh
RUN chmod +x /usr/local/bin/start-computer.sh

# CDP browser driver + chromium wrapper (safe flags for unprivileged
# containers; shadows /usr/bin/chromium via PATH order).
COPY browser-cdp.mjs /usr/local/lib/cortex/browser-cdp.mjs
COPY chromium-wrapper.sh /usr/local/bin/chromium
RUN chmod +x /usr/local/bin/chromium /usr/local/lib/cortex/browser-cdp.mjs

# Persistent per-agent home + workspace are bind-mounted by computer.ts.
ENV HOME=/home/agent
WORKDIR /home/agent
ENTRYPOINT ["/usr/local/bin/start-computer.sh"]
