#!/bin/sh
# Install (or with --uninstall, remove) the battery GPU cap. Run with sudo.
set -eu
[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
cd "$(dirname "$0")"

if [ "${1:-}" = --uninstall ]; then
	systemctl disable battery-powercap.service || true
	rm -f /usr/local/sbin/battery-powercap /etc/udev/rules.d/99-battery-powercap.rules \
		/etc/systemd/system/battery-powercap.service /usr/lib/systemd/system-sleep/battery-powercap
	systemctl daemon-reload
	udevadm control --reload
	nvidia-smi -rgc >/dev/null
	echo "removed; GPU clock cap cleared"
	exit 0
fi

install -m 755 battery-powercap /usr/local/sbin/battery-powercap
install -m 644 99-battery-powercap.rules /etc/udev/rules.d/99-battery-powercap.rules
install -m 644 battery-powercap.service /etc/systemd/system/battery-powercap.service
install -m 755 sleep-hook /usr/lib/systemd/system-sleep/battery-powercap
systemctl daemon-reload
udevadm control --reload
systemctl enable battery-powercap.service
systemctl start battery-powercap.service
journalctl -u battery-powercap.service -n 1 --no-pager -o cat
