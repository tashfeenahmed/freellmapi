#!/bin/bash
# deb/rpm postinst: electron-builder's stock after-install.tpl with one change.
# The stock script runs `unshare --user` to decide whether chrome-sandbox needs
# setuid, but it runs as root, which is always allowed to. Ubuntu 23.10+ blocks
# it for normal users, so the stock script set 0755, undid the afterPack chmod
# (#1229), and the app aborted at launch. Chromium only uses the setuid helper
# when user namespaces are not available, so 4755 is right everywhere.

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
