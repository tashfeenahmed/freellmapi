#!/bin/bash
# deb/rpm postinst, replacing electron-builder's default template (#2360).
#
# The stock template decides whether chrome-sandbox needs to be SUID by
# testing, during postinst, whether unshare(1) can make a user namespace —
# which always runs as root. Root can create one regardless of whether the
# *actual, non-root* user who later launches the app can: several distros
# (Ubuntu 23.10+ among them) restrict unprivileged user namespaces via
# AppArmor by default unless a
# profile allows it, with no such profile shipped for this app. The stock
# check reports "supported" in that case, strips the SUID bit
# (chmod 0755), and the app then has no usable sandbox at all — Chromium's GPU
# process repeatedly fails to launch and the whole app dies with
# "GPU process isn't usable. Goodbye." before any window ever shows, with
# nothing on screen to tell the user why.
#
# The setuid sandbox always works, whether or not unprivileged user namespaces
# also happen to: it uses real root via SUID instead of relying on them. So
# unlike the stock template, set it unconditionally instead of probing first
# (src/gpu-recovery-linux.ts is a second line of defense if a sandbox-unrelated
# cause still prevents the GPU process from starting).

if type update-alternatives 2>/dev/null >&1; then
    # Remove previous link if it doesn't use update-alternatives
    if [ -L '/usr/bin/${executable}' -a -e '/usr/bin/${executable}' -a "`readlink '/usr/bin/${executable}'`" != '/etc/alternatives/${executable}' ]; then
        rm -f '/usr/bin/${executable}'
    fi
    update-alternatives --install '/usr/bin/${executable}' '${executable}' '/opt/${sanitizedProductName}/${executable}' 100 || ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
else
    ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
fi

chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox' || true

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi
