#!/bin/bash
# The beta's packaged real-audio smoke (D-825 under D-842) in an isolated container with no sound card: a desktop-like
# session for the fixture user (Xvfb, a session D-Bus at the runtime dir, the user's PulseAudio with no hardware modules),
# then the branch's own realaudio.py unchanged: a temporary null sink, the installed app unmuted into it, the monitor
# compared with the clip. $1 = the .deb.
set -euo pipefail
# INSTALL_SUDO_USER: install as `sudo dpkg -i` by that user would (the package's after-install then sets up the audio
# group's memory-lock limit for them, D-861). What the user's sessions get is printed (runuser's PAM applies limits.d).
SUDO_USER="${INSTALL_SUDO_USER:-}" dpkg -i "$1" | grep -i "signals & sorcery" || true
echo "LIMITS $(cat /etc/security/limits.d/95-signals-and-sorcery.conf 2>/dev/null | grep -v '^#' | tr '\n' ' ')"
echo "GROUPS fixture: $(id -nG fixture)"
echo "MEMLOCK in fixture's session: $(runuser -u fixture -- sh -c 'ulimit -l')"
test ! -e /dev/snd && echo "no sound card in the container"
U=fixture; UID_=$(id -u $U); RUN=/run/user/$UID_
mkdir -p $RUN && chown $U:$U $RUN && chmod 700 $RUN
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp >/dev/null 2>&1 &
sleep 1
runuser -u $U -- env XDG_RUNTIME_DIR=$RUN dbus-daemon --session --address=unix:path=$RUN/bus --fork --nopidfile >/dev/null
# No default.pa (-n): only the native protocol, so pactl and parec work; realaudio.py loads its null sink itself.
runuser -u $U -- env HOME=/home/$U XDG_RUNTIME_DIR=$RUN pulseaudio --daemonize=yes --exit-idle-time=-1 -n \
  --load=module-native-protocol-unix >/dev/null 2>&1
sleep 1
runuser -u $U -- env HOME=/home/$U XDG_RUNTIME_DIR=$RUN pactl info | grep -E "^Server Name" || { echo "PulseAudio did not start"; exit 1; }
# The harness itself first: a tone through ALSA `default` (the pulse plugin) into a temporary null sink must reach its
# monitor. If this fails, the container is at fault, not the app.
P="runuser -u $U -- env HOME=/home/$U XDG_RUNTIME_DIR=$RUN"
M=$($P pactl load-module module-null-sink sink_name=harness_check rate=48000 channels=2)
sox -n -r 48000 -c 2 -b 16 /tmp/tone.wav synth 2 sine 440 vol 0.5 2>/dev/null; chmod 644 /tmp/tone.wav
$P timeout 6 parec -d harness_check.monitor --format=s16le --rate=48000 --channels=2 --raw > /tmp/harness.raw &
PAREC=$!
sleep 0.5
$P env PULSE_SINK=harness_check timeout 10 aplay -q -D default /tmp/tone.wav
wait $PAREC || true
$P pactl unload-module $M
python3 -c "
import struct; b=open('/tmp/harness.raw','rb').read(); n=len(b)//2
s=struct.unpack('<%dh'%n,b[:2*n]) if n else ()
print('HARNESS aplay(default)->null sink monitor: frames', n//2, 'peak', max((abs(x) for x in s), default=0))"
trap 'cp /var/tmp/sas-d842-* /out/ 2>/dev/null || true' EXIT
python3 -I /smoke/realaudio.py $U
