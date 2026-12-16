#!/usr/bin/env bash
set -e

GITHUB_REPO="cloudzillion/relay"
REQUESTED_VERSION="latest"
PRINTER_PORT=""
PRINTER_IP=""
SERVER_URL="https://cloudzillion.com"
STATION_ID=""
STATION_KEY=""
LOG_LEVEL="info"

for arg in "$@"; do
  case $arg in
    --station-id=*) STATION_ID="${arg#*=}" ;;
    --key=*) STATION_KEY="${arg#*=}" ;;
    --server-url=*) SERVER_URL="${arg#*=}" ;;
    --printer-ip=*) PRINTER_IP="${arg#*=}" ;;
    --printer-port=*) PRINTER_PORT="${arg#*=}" ;;
    --log-level=*) LOG_LEVEL="${arg#*=}" ;;
    --version=*) REQUESTED_VERSION="${arg#*=}" ;;
    *) ;;
  esac
done

if [ -z "$STATION_ID" ] || [ -z "$STATION_KEY" ]; then
    echo "================================================================="
    echo " Cloudzillion Relay Installer (cloudzillion-relay)"
    echo "================================================================="
    echo " Error: Missing required arguments (--station-id and --key)."
    echo " Usage:"
    echo "   curl -sSL https://raw.githubusercontent.com/${GITHUB_REPO}/main/scripts/install.sh | bash -s -- \\"
    echo "     --station-id=YOUR_STATION_ID \\"
    echo "     --key=YOUR_STATION_KEY \\"
    echo "     [--server-url=https://cloudzillion.com] \\"
    echo "     [--printer-ip=192.168.0.102] \\"
    echo "     [--printer-port=9100] \\"
    echo "     [--log-level=info] \\"
    echo "     [--version=latest]"
    echo "================================================================="
    exit 1
fi

OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"

case "$OS_NAME" in
  Linux*) PLATFORM="linux" ;;
  Darwin*) PLATFORM="darwin" ;;
  *) echo "Unsupported OS: $OS_NAME"; exit 1 ;;
esac

case "$ARCH_NAME" in
  x86_64|amd64) ARCH="x64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) echo "Unsupported Architecture: $ARCH_NAME"; exit 1 ;;
esac

TARGET_TUPLE="${PLATFORM}-${ARCH}"
echo "==> Detected environment: ${TARGET_TUPLE} (${OS_NAME})"

# Resolve GitHub release asset URL
if [ "$REQUESTED_VERSION" = "latest" ]; then
  BINARY_URL="https://github.com/${GITHUB_REPO}/releases/latest/download/cloudzillion-relay-${TARGET_TUPLE}"
else
  BINARY_URL="https://github.com/${GITHUB_REPO}/releases/download/${REQUESTED_VERSION}/cloudzillion-relay-${TARGET_TUPLE}"
fi

INSTALL_DIR="/usr/local/bin"
BINARY_PATH="${INSTALL_DIR}/cloudzillion-relay"

echo "==> Downloading cloudzillion-relay [${REQUESTED_VERSION}] from ${BINARY_URL}..."
sudo mkdir -p "${INSTALL_DIR}"
sudo curl -fsSL "${BINARY_URL}" -o "${BINARY_PATH}"
sudo chmod +x "${BINARY_PATH}"

if [ "$PLATFORM" = "linux" ]; then
    # Gracefully disable legacy cz-relay service if upgrading
    if systemctl list-unit-files 2>/dev/null | grep -q '^cz-relay.service'; then
        echo "==> Migrating legacy cz-relay systemd service..."
        sudo systemctl stop cz-relay 2>/dev/null || true
        sudo systemctl disable cz-relay 2>/dev/null || true
    fi

    echo "==> Configuring Linux systemd service (/etc/systemd/system/cloudzillion-relay.service)..."
    OPTIONAL_PRINTER_ENV=""
    if [ -n "$PRINTER_IP" ]; then
        OPTIONAL_PRINTER_ENV="${OPTIONAL_PRINTER_ENV}Environment=CZ_PRINTER_IP=${PRINTER_IP}\n"
    fi
    if [ -n "$PRINTER_PORT" ]; then
        OPTIONAL_PRINTER_ENV="${OPTIONAL_PRINTER_ENV}Environment=CZ_PRINTER_PORT=${PRINTER_PORT}\n"
    fi

    sudo bash -c "cat > /etc/systemd/system/cloudzillion-relay.service" <<EOF
[Unit]
Description=Cloudzillion Hardware Relay Daemon (cloudzillion-relay)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${USER}
Environment=CZ_SERVER_URL=${SERVER_URL}
Environment=CZ_STATION_ID=${STATION_ID}
Environment=CZ_STATION_KEY=${STATION_KEY}
Environment=CZ_LOG_LEVEL=${LOG_LEVEL}
$(printf "%b" "${OPTIONAL_PRINTER_ENV}")ExecStart=${BINARY_PATH}
Restart=always
RestartSec=5
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

    sudo systemctl daemon-reload
    sudo systemctl enable cloudzillion-relay
    sudo systemctl restart cloudzillion-relay

    echo "================================================================="
    echo " ✓ cloudzillion-relay is running as a systemd service (Ubuntu/Debian)."
    echo " Check status: sudo systemctl status cloudzillion-relay"
    echo " View logs:    sudo journalctl -u cloudzillion-relay -f"
    echo "================================================================="

elif [ "$PLATFORM" = "darwin" ]; then
    echo "==> Configuring macOS launchd LaunchAgent..."
    PLIST_DIR="${HOME}/Library/LaunchAgents"
    LEGACY_PLIST="${PLIST_DIR}/com.cloudzillion.cz-relay.plist"
    PLIST_PATH="${PLIST_DIR}/com.cloudzillion.relay.plist"
    mkdir -p "${PLIST_DIR}"

    if [ -f "${LEGACY_PLIST}" ]; then
        echo "==> Unloading legacy com.cloudzillion.cz-relay LaunchAgent..."
        launchctl unload "${LEGACY_PLIST}" 2>/dev/null || true
        rm -f "${LEGACY_PLIST}"
    fi

    launchctl unload "${PLIST_PATH}" 2>/dev/null || true

    OPTIONAL_PLIST_PRINTER=""
    if [ -n "$PRINTER_IP" ]; then
        OPTIONAL_PLIST_PRINTER="${OPTIONAL_PLIST_PRINTER}        <key>CZ_PRINTER_IP</key>\n        <string>${PRINTER_IP}</string>\n"
    fi
    if [ -n "$PRINTER_PORT" ]; then
        OPTIONAL_PLIST_PRINTER="${OPTIONAL_PLIST_PRINTER}        <key>CZ_PRINTER_PORT</key>\n        <string>${PRINTER_PORT}</string>\n"
    fi

    cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.cloudzillion.relay</string>
    <key>ProgramArguments</key>
    <array>
        <string>${BINARY_PATH}</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>CZ_SERVER_URL</key>
        <string>${SERVER_URL}</string>
        <key>CZ_STATION_ID</key>
        <string>${STATION_ID}</string>
        <key>CZ_STATION_KEY</key>
        <string>${STATION_KEY}</string>
        <key>CZ_LOG_LEVEL</key>
        <string>${LOG_LEVEL}</string>
$(printf "%b" "${OPTIONAL_PLIST_PRINTER}")    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/tmp/cloudzillion-relay.stdout.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/cloudzillion-relay.stderr.log</string>
</dict>
</plist>
EOF

    launchctl load -w "${PLIST_PATH}"

    echo "================================================================="
    echo " ✓ cloudzillion-relay is running as a launchd daemon (macOS)."
    echo " View logs: tail -f /tmp/cloudzillion-relay.stdout.log"
    echo "================================================================="
fi
