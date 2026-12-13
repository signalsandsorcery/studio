# The Linux packaged smokes in a container: Ubuntu 22.04 with the app's runtime libraries, Xvfb and a fixture user
# (uid 1000); PulseAudio for D-842's temporary null sink only (the container has no sound card), its client tools, ALSA's
# pulse plugin, and the X11 libraries Surge XT's editor needs (the editor smoke).
FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    libgtk-3-0 libnotify4 libnss3 libxss1 libxtst6 xdg-utils libatspi2.0-0 libuuid1 libsecret-1-0 libasound2 libblas3 \
    libgbm1 libdrm2 xvfb xauth dbus dbus-x11 python3 procps ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -u 1000 fixture
RUN apt-get update && apt-get install -y --no-install-recommends pulseaudio pulseaudio-utils libasound2-plugins x11-utils alsa-utils sox libxcb-cursor0 libxcb-xkb1 libxkbcommon-x11-0 xclip \
 && rm -rf /var/lib/apt/lists/*
