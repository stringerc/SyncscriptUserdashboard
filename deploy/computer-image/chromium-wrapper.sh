#!/bin/sh
# cortex-chromium wrapper — installed as /usr/local/bin/chromium so it
# shadows the apk binary on PATH. Containers run unprivileged
# (cap-drop ALL, host uid) so chromium's sandbox can't initialize —
# these flags are the standard container-safe set, not a security
# reduction (the container itself IS the sandbox).
exec /usr/bin/chromium --no-sandbox --disable-dev-shm-usage --disable-gpu "$@"
