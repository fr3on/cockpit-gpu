#!/bin/sh
# Removes the Cockpit GPU page and stops the history logger.
# Saved history is kept unless you pass --purge.
set -u
systemctl --user disable --now cockpit-gpu-logger.service 2>/dev/null || true
rm -f "$HOME/.config/systemd/user/cockpit-gpu-logger.service"
systemctl --user daemon-reload 2>/dev/null || true
rm -rf "$HOME/.local/share/cockpit/gpu"
if [ "${1:-}" = "--purge" ]; then
    rm -rf "$HOME/.local/share/cockpit-gpu"
    echo "Removed the page, the logger and the saved history."
else
    echo "Removed the page and the logger. History kept in $HOME/.local/share/cockpit-gpu (use --purge to delete it)."
fi
