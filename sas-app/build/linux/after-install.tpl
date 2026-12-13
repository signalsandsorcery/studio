#!/bin/bash

if type update-alternatives >/dev/null 2>&1; then
    # Remove previous link if it doesn't use update-alternatives
    if [ -L '/usr/bin/${executable}' -a -e '/usr/bin/${executable}' -a "`readlink '/usr/bin/${executable}'`" != '/etc/alternatives/${executable}' ]; then
        rm -f '/usr/bin/${executable}'
    fi
    update-alternatives --install '/usr/bin/${executable}' '${executable}' '/opt/${sanitizedProductName}/${executable}' 100 || ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
else
    ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
fi

# Check if user namespaces are supported by the kernel and working with a quick test:
if ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    # Use SUID chrome-sandbox only on systems without user namespaces:
    chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
else
    chmod 0755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi

# Install apparmor profile. (Ubuntu 24+)
# First check if the version of AppArmor running on the device supports our profile.
# This is in order to keep backwards compatibility with Ubuntu 22.04 which does not support abi/4.0.
# In that case, we just skip installing the profile since the app runs fine without it on 22.04.
#
# Those apparmor_parser flags are akin to performing a dry run of loading a profile.
# https://wiki.debian.org/AppArmor/HowToUse#Dumping_profiles
#
# Unfortunately, at the moment AppArmor doesn't have a good story for backwards compatibility.
# https://askubuntu.com/questions/1517272/writing-a-backwards-compatible-apparmor-profile
if apparmor_status --enabled > /dev/null 2>&1; then
  APPARMOR_PROFILE_SOURCE='/opt/${sanitizedProductName}/resources/apparmor-profile'
  APPARMOR_PROFILE_TARGET='/etc/apparmor.d/${executable}'
  if apparmor_parser --skip-kernel-load --debug "$APPARMOR_PROFILE_SOURCE" > /dev/null 2>&1; then
    cp -f "$APPARMOR_PROFILE_SOURCE" "$APPARMOR_PROFILE_TARGET"

    # Updating the current AppArmor profile is not possible and probably not meaningful in a chroot'ed environment.
    # Use cases are for example environments where images for clients are maintained.
    # There, AppArmor might correctly be installed, but live updating makes no sense.
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      # Extra flags taken from dh_apparmor:
      # > By using '-W -T' we ensure that any abstraction updates are also pulled in.
      # https://wiki.debian.org/AppArmor/Contribute/FirstTimeProfileImport
      apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_PROFILE_TARGET"
    fi
  else
    echo "Skipping the installation of the AppArmor profile as this version of AppArmor does not seem to support the bundled profile"
  fi
fi

# --- Signals & Sorcery (E12): above is electron-builder's own after-install script, verbatim (a test keeps it so). ---
# The memory-lock limit: the engine keeps samples in locked memory for realtime playback, and stock Ubuntu's 8 MiB is
# far under what it needs. As JACK's packages do, members of the audio group may lock memory and use realtime priority.
# Written here, not packaged, so that removing the package removes it (after-remove).
SAS_LIMITS=/etc/security/limits.d/95-signals-and-sorcery.conf
if [ -d /etc/security/limits.d ]; then
  printf '%s\n' \
    '# Installed by the signals-and-sorcery package (removed with it): realtime audio for the audio group.' \
    '@audio - memlock unlimited' \
    '@audio - rtprio 95' > "$SAS_LIMITS"
  chmod 644 "$SAS_LIMITS"
fi
# Desktop sessions: the systemd user manager does not read limits.d (Ubuntu's PAM stack for it has no pam_limits),
# so whatever it starts would keep its 8 MiB. Its limit is raised too, bounded at 4 GiB (four times the engine's
# budget), for every user's manager, from their next login. (On Ubuntu 22.04's GNOME, apps started from the menu are
# gnome-shell's children and get limits.d through the login's PAM; this covers sessions and apps the manager starts.)
# Removed with the package (after-remove).
SAS_DROPIN_DIR=/etc/systemd/system/user@.service.d
SAS_DROPIN=$SAS_DROPIN_DIR/90-signals-and-sorcery.conf
if [ -d /etc/systemd/system ]; then
  mkdir -p "$SAS_DROPIN_DIR"
  printf '%s\n' \
    '# Installed by the signals-and-sorcery package (removed with it): desktop apps may keep samples in memory.' \
    '[Service]' \
    'LimitMEMLOCK=4G' > "$SAS_DROPIN"
  chmod 644 "$SAS_DROPIN"
  if [ -d /run/systemd/system ]; then
    systemctl daemon-reload || true
  fi
fi
# The user who ran the install (sudo, or pkexec from a software centre) joins the audio group, so the limit applies to
# them after their next login. This runs as root, so the name is trusted only after getent resolves it to an existing
# regular account (uid 1000-59999, not root) whose name and uid match what was given; anything else (a missing user,
# odd characters, root, a system account) skips usermod and prints the command instead.
SAS_HOW="Signals & Sorcery: to let samples stay in memory, run: sudo usermod -aG audio \$USER   then log out and back in."
SAS_ENT=
if [ -n "$SUDO_USER" ]; then
  case "$SUDO_USER" in
    *[!a-z0-9._-]*|[!a-z_]*) ;;
    *) SAS_ENT=$(getent passwd -- "$SUDO_USER") ;;
  esac
elif [ -n "$PKEXEC_UID" ]; then
  case "$PKEXEC_UID" in
    *[!0-9]*) ;;
    *) SAS_ENT=$(getent passwd -- "$PKEXEC_UID") ;;
  esac
fi
SAS_NAME=$(printf '%s' "$SAS_ENT" | cut -d: -f1)
SAS_UID=$(printf '%s' "$SAS_ENT" | cut -d: -f3)
SAS_OK=
case "$SAS_UID" in
  ''|*[!0-9]*) ;;
  *) if [ "$SAS_UID" -ge 1000 ] && [ "$SAS_UID" -lt 60000 ] && [ "$SAS_NAME" != root ]; then
       if { [ -n "$SUDO_USER" ] && [ "$SAS_NAME" = "$SUDO_USER" ]; } || { [ -z "$SUDO_USER" ] && [ "$SAS_UID" = "$PKEXEC_UID" ]; }; then
         SAS_OK=1
       fi
     fi ;;
esac
if [ -n "$SAS_OK" ] && getent group audio >/dev/null; then
  if id -nG -- "$SAS_NAME" | tr ' ' '\n' | grep -qx audio; then
    echo "Signals & Sorcery: $SAS_NAME is in the audio group already."
  elif usermod -aG audio -- "$SAS_NAME"; then
    echo "Signals & Sorcery: added $SAS_NAME to the audio group. Log out and back in once so samples can stay in memory."
  else
    echo "$SAS_HOW"
  fi
else
  echo "$SAS_HOW"
fi
