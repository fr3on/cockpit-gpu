#!/bin/sh
# Installs the Cockpit GPU page and its history logger for the current user.
set -e
here=$(cd "$(dirname "$0")" && pwd)
dst="$HOME/.local/share/cockpit/gpu"
mkdir -p "$dst" "$HOME/.config/systemd/user" "$HOME/.local/share/cockpit-gpu"
# history holds process names and memory use: owner only (also fixes files from older versions)
chmod 700 "$HOME/.local/share/cockpit-gpu"
chmod 600 "$HOME/.local/share/cockpit-gpu"/*.jsonl 2>/dev/null || true
for f in manifest.json index.html gpu.js gpu.css gpu-collect.py; do cp -f "$here/gpu/$f" "$dst/"; done
cp -f "$here/cockpit-gpu-logger.service" "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now cockpit-gpu-logger.service
systemctl --user restart cockpit-gpu-logger.service   # pick up a newer gpu-collect.py
# Keep the logger running when nobody is logged in (may ask for a password).
loginctl enable-linger "$USER" 2>/dev/null || echo "note: run 'sudo loginctl enable-linger $USER' to keep logging after logout"
echo "Installed. History is written to $HOME/.local/share/cockpit-gpu"
