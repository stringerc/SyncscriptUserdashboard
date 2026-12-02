#!/bin/sh
# cortex-computer entrypoint: ttyd web terminal on :7681 + keep-alive.
# docker exec sessions land in /workspace via computer.ts.
set -e
mkdir -p /home/agent /workspace 2>/dev/null || true
# ttyd serves an interactive shell; -W allows write/exec. Bound to all
# interfaces inside the container — host publish is 127.0.0.1 only.
ttyd -W -p 7681 -t fontSize=14 sh &
exec sleep infinity
