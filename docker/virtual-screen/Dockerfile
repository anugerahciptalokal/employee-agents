# syntax=docker/dockerfile:1
FROM ubuntu:24.04

ARG DEBIAN_FRONTEND=noninteractive
ARG TARGETARCH

# 1. Install X11 virtual display server, window manager, VNC, websockify, noVNC, and Chromium
RUN apt-get update && apt-get install --yes --no-install-recommends \
    ca-certificates curl git tini procps \
    xvfb x11vnc openbox autocutsel \
    novnc websockify python3 python3-numpy \
    chromium-browser fonts-noto-color-emoji fonts-dejavu-core \
    libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
    libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
    libgbm1 libasound2t64 \
    && rm -rf /var/lib/apt/lists/*

# 2. Setup non-root user 'employeeagents'
RUN userdel --remove ubuntu 2>/dev/null || true \
    && useradd --uid 1000 --user-group --home-dir /home/employeeagents --create-home --shell /bin/bash employeeagents \
    && install -d -o employeeagents -g employeeagents -m 0700 /run/employeeagents

# 3. Setup workspace directory
WORKDIR /app
COPY docker/virtual-screen/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

USER employeeagents
WORKDIR /home/employeeagents

EXPOSE 3050 6080

ENV LANG=C.UTF-8 \
    DISPLAY=:0 \
    RESOLUTION=1440x900 \
    XDG_RUNTIME_DIR=/run/employeeagents

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]

