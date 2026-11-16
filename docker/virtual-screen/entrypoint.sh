#!/bin/bash
set -euo pipefail

# 1. Clean up stale X11 socket locks
rm -f /tmp/.X0-lock /tmp/.X11-unix/X0

# 2. Start virtual X11 display (configurable resolution, default 1440x900)
DISPLAY_NUM="${DISPLAY_NUM:-:0}"
SCREEN_RES="${RESOLUTION:-1440x900}"
echo "[VIRTUAL-SCREEN] Starting Xvfb on display ${DISPLAY_NUM} with resolution ${SCREEN_RES}..."
Xvfb "${DISPLAY_NUM}" -screen 0 "${SCREEN_RES}x24" -nolisten tcp >/dev/null 2>&1 &
export DISPLAY="${DISPLAY_NUM}"

# Wait until X11 virtual display is active
RETRY_COUNT=0
while [ $RETRY_COUNT -lt 30 ]; do
  if [ -e "/tmp/.X11-unix/X${DISPLAY_NUM#:}" ]; then
    break
  fi
  sleep 0.1
  RETRY_COUNT=$((RETRY_COUNT + 1))
done

# 3. Start lightweight window manager
echo "[VIRTUAL-SCREEN] Launching Openbox window manager..."
openbox >/dev/null 2>&1 &

# 4. Start clipboard synchronization
echo "[VIRTUAL-SCREEN] Initializing clipboard synchronization..."
autocutsel -fork >/dev/null 2>&1 || true
autocutsel -selection PRIMARY -fork >/dev/null 2>&1 || true

# 5. Start x11vnc daemon on port 5900
VNC_PORT="${VNC_PORT:-5900}"
echo "[VIRTUAL-SCREEN] Starting x11vnc on 127.0.0.1:${VNC_PORT} (60 FPS low-latency mode)..."
x11vnc -display "${DISPLAY_NUM}" \
  -forever \
  -listen 127.0.0.1 \
  -rfbport "${VNC_PORT}" \
  -shared \
  -nopw \
  -wait 16 \
  -defer 16 >/dev/null 2>&1 &

# 6. Start websockify bridge on port 6080
WS_PORT="${WS_PORT:-6080}"
echo "[VIRTUAL-SCREEN] Starting websockify bridge on port ${WS_PORT} -> 127.0.0.1:${VNC_PORT}..."
websockify --web /usr/share/novnc --heartbeat 15 "${WS_PORT}" "127.0.0.1:${VNC_PORT}" >/dev/null 2>&1 &

echo "=========================================================="
echo " Employee Agents Virtual Screen Sandbox is ready!"
echo " Display:       ${DISPLAY_NUM} (${SCREEN_RES})"
echo " VNC Server:    127.0.0.1:${VNC_PORT}"
echo " WebSocket VNC: 0.0.0.0:${WS_PORT}"
echo "=========================================================="

# 7. Execute passed command or wait
if [ $# -gt 0 ]; then
  exec "$@"
else
  # Keep entrypoint alive
  wait -n
fi

