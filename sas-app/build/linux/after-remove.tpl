#!/bin/bash

# Delete the link to the binary
# update-alternatives --remove <name> <path>: 'path' must be the registered alternative binary,
# not the generic symlink — see https://man7.org/linux/man-pages/man1/update-alternatives.1.html
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/opt/${sanitizedProductName}/${executable}'
else
    rm -f '/usr/bin/${executable}'
fi

APPARMOR_PROFILE_DEST='/etc/apparmor.d/${executable}'

# Remove and unload apparmor profile.
if [ -f "$APPARMOR_PROFILE_DEST" ]; then
  # Unload the profile from the running kernel before deleting the file so the
  # policy is not left enforced until the next reboot.  Mirror the chroot guard
  # used in the after-install script — live AppArmor operations are not
  # meaningful inside a chroot.
  # https://wiki.debian.org/AppArmor/HowToUse
  if apparmor_status --enabled > /dev/null 2>&1; then
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --remove "$APPARMOR_PROFILE_DEST" || true
    fi
  fi
  rm -f "$APPARMOR_PROFILE_DEST"
fi
# --- Signals & Sorcery (E12): above is electron-builder's own after-remove script, verbatim (a test keeps it so). ---
# The memory-lock limits after-install wrote (limits.d, the user manager drop-in): gone with the package, not on an
# upgrade (which writes them again).
# Group memberships are left as they are (a user may have been in the audio group before).
if [ "$1" = remove ] || [ "$1" = purge ]; then
  rm -f /etc/security/limits.d/95-signals-and-sorcery.conf
  rm -f /etc/systemd/system/user@.service.d/90-signals-and-sorcery.conf
  rmdir --ignore-fail-on-non-empty /etc/systemd/system/user@.service.d 2>/dev/null || true
  if [ -d /run/systemd/system ]; then
    systemctl daemon-reload || true
  fi
fi
