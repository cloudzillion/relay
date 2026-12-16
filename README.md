# Cloudzillion Relay (`cloudzillion-relay`)

Lightweight on-premises hardware relay daemon that bridges the Cloudzillion cloud server to local store LAN hardware—including multi-lane network printers, IP/PoE security cameras, and local HTTP devices—over a single outbound Server-Sent Events (SSE) connection.

No inbound firewall rules, port forwarding, or static public IP addresses are required on site.

---

## Capabilities

| Capability                               | SSE Event Types                                     | Description                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Multi-Printer Routing (`print.raw`)**  | `PRINT_JOB`, `TEST_PRINT`, `RECEIPT_JOB`, `TAG_JOB`, `TAG_ZPL` | Routes raw binary print payloads to multiple LAN printers (e.g., Receipt Printer + Tag Printer) with live dashboard IP/port/protocol updates—**no container restart required**. Supports `ESC/POS`, `StarPRNT` / `Star Line`, `ZPL`, `IPP`, and `raw` over TCP (default port `9100`) with per-target FIFO serialization queues. |
| **Camera Snapshots (`camera.snapshot`)** | `CAMERA_SNAPSHOT`                                   | Fetches still frames from local LAN HTTP camera endpoints and uploads directly to a backend-provided **presigned upload URL** in **object storage**, returning lightweight metadata to the backend API.                                                                                                                         |
| **CCTV Clip Extraction (`camera.clip`)** | `CAMERA_CLIP`                                       | Captures live RTSP streams (`-rtsp_transport tcp`) or NVR playback windows via `ffmpeg` (`-c copy -movflags +faststart` by default, with optional H.264 transcoding), uploads directly to **object storage** via a presigned upload URL, and deletes temporary files immediately after upload.                                  |
| **Local LAN HTTP Fetch (`local.http`)**  | `LOCAL_FETCH`                                       | Queries local LAN HTTP/HTTPS hardware endpoints (printer status pages, scales, local controllers) with optional presigned upload or bounded lightweight responses.                                                                                                                                                              |
| **LAN Diagnostics (`lan.probe`)**        | `LAN_PROBE`                                         | Tests TCP port and HTTP reachability from inside the relay host/container to configured LAN devices, reporting exact latency and socket error codes (`ECONNREFUSED`, `ETIMEDOUT`, `EHOSTUNREACH`) back to the dashboard.                                                                                                        |

### Built-In Reliability & Security

- **Zero-Restart Printer Configuration:** Receives live printer updates via SSE config events (`CONNECTED`, `STATION_CONFIG`, `CONFIG_UPDATE`, `PRINTER_CONFIG`) and per-job target metadata.
- **Isolated Execution Queues:** Per-`host:port` FIFO queues prevent concurrent port `9100` socket collisions on the same printer while allowing multiple printers on the LAN to print simultaneously. Heavy media/video jobs run in a separate bounded worker queue (max `CZ_MAX_CONCURRENT_MEDIA_JOBS` jobs concurrently; default `2`) so video capture never delays POS printing.
- **Job Deduplication:** Tracks recently processed `jobId`s (LRU cache of 500 entries) so SSE reconnect replays never double-print receipts or tags.
- **LAN SSRF Guardrails & Credential Redaction:** Restricts dynamic LAN targets to private RFC 1918 networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) and `.local` hosts by default, and masks embedded credentials (`rtsp://user:pass@...` -> `rtsp://***:***@...`) in all logs and error acknowledgments.

---

## Architecture Overview

```mermaid
flowchart TD
    API["Cloudzillion Backend API & Database Server"]
    OBJ["Object Storage (Presigned Upload URL)"]
    RELAY["Cloudzillion Relay (cloudzillion-relay)"]
    P1["Receipt Printer (e.g. Star TSP100IV :9100)"]
    P2["Tag Printer (e.g. Epson TM-U220B :9100)"]
    CAM["Local IP / PoE Camera or NVR (HTTP / RTSP)"]

    API -->|"Outbound HTTPS SSE Stream + Live Config"| RELAY
    RELAY -->|"Raw TCP 9100 (StarPRNT / ESC/POS / ZPL)"| P1
    RELAY -->|"Raw TCP 9100 (Per-Target FIFO Queue)"| P2
    RELAY -->|"Local LAN HTTP / RTSP Capture"| CAM
    RELAY -->|"Direct HTTP PUT (Snapshots & Video Clips)"| OBJ
    RELAY -->|"Lightweight POST /ack (Status & Telemetry)"| API
```

---

## Quick Start (Docker — Recommended)

The official multi-architecture Docker image (`ghcr.io/cloudzillion/relay:latest`) supports `linux/amd64` and `linux/arm64`, bundles `ffmpeg` for CCTV clip extraction, and uses standard Docker **bridge** networking across **macOS**, **Ubuntu / Debian**, and **Windows 11** (`--network host` is not required).

> **Note:** You do **not** need to pass `CZ_PRINTER_IP` or `CZ_PRINTER_PORT` when starting Docker. Manage all printer IPs, ports, and protocols directly in the Cloudzillion dashboard—changes take effect immediately.

### Option A: `docker run`

#### macOS (Apple Silicon & Intel) and Ubuntu / Debian (`bash` / `zsh`)

```bash
docker run -d \
  --name cloudzillion-relay \
  --restart unless-stopped \
  -e CZ_SERVER_URL="https://cloudzillion.com" \
  -e CZ_STATION_ID="YOUR_STATION_UUID" \
  -e CZ_STATION_KEY="YOUR_STATION_KEY" \
  ghcr.io/cloudzillion/relay:latest
```

View live logs:

```bash
docker logs -f cloudzillion-relay
```

#### Windows 11 (`PowerShell`)

```powershell
docker run -d `
  --name cloudzillion-relay `
  --restart unless-stopped `
  -e CZ_SERVER_URL="https://cloudzillion.com" `
  -e CZ_STATION_ID="YOUR_STATION_UUID" `
  -e CZ_STATION_KEY="YOUR_STATION_KEY" `
  ghcr.io/cloudzillion/relay:latest
```

View live logs:

```powershell
docker logs -f cloudzillion-relay
```

### Option B: Docker Compose (All Platforms)

1. Download `docker-compose.yml`:
   - **macOS / Ubuntu / Debian (`bash` / `zsh`):**
     ```bash
     curl -fsSLO https://raw.githubusercontent.com/cloudzillion/relay/main/docker-compose.yml
     ```
   - **Windows 11 (`PowerShell`):**
     ```powershell
     Invoke-WebRequest -Uri "https://raw.githubusercontent.com/cloudzillion/relay/main/docker-compose.yml" -OutFile "docker-compose.yml"
     ```

2. Create a `.env` file alongside `docker-compose.yml`:

   ```env
   CZ_SERVER_URL=https://cloudzillion.com
   CZ_STATION_ID=00000000-0000-0000-0000-000000000000
   CZ_STATION_KEY=your_raw_station_secret_here
   CZ_LOG_LEVEL=info
   ```

3. Start the container:

   ```bash
   docker compose up -d
   docker compose logs -f
   ```

### Upgrading from Older `cz-relay` Containers

If an older `cz-relay` container is running on the host, remove it before starting `cloudzillion-relay`:

```bash
docker stop cz-relay && docker rm cz-relay
docker pull ghcr.io/cloudzillion/relay:latest
```

Then run `docker run` or `docker compose up -d` using the commands above.

---

## Configuration Reference

Every configuration option uses a canonical `CZ_*` variable name with a single `CLOUDZILLION_*` alias. When both are set, **`CZ_*` always takes precedence** over `CLOUDZILLION_*`. Empty or whitespace-only values are ignored and fall back to the alias or default.

| Variable                       | Alias                                    | Required | Default                    | Description                                                                                                                                                            |
| ------------------------------ | ---------------------------------------- | -------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CZ_STATION_ID`                | `CLOUDZILLION_STATION_ID`                | **Yes**  | —                          | UUID of the registered Cloudzillion station.                                                                                                                           |
| `CZ_STATION_KEY`               | `CLOUDZILLION_STATION_KEY`               | **Yes**  | —                          | Station authentication secret.                                                                                                                                         |
| `CZ_SERVER_URL`                | `CLOUDZILLION_SERVER_URL`                | No       | `https://cloudzillion.com` | Base URL of the Cloudzillion backend API.                                                                                                                              |
| `CZ_PRINTER_IP`                | `CLOUDZILLION_PRINTER_IP`                | No       | _(none)_                   | **Optional fallback** printer IPv4 address used only when a print job and live station config omit a target IP. Leave unset to manage all printers from the dashboard. |
| `CZ_PRINTER_PORT`              | `CLOUDZILLION_PRINTER_PORT`              | No       | `9100`                     | **Optional fallback** TCP port (`1`–`65535`) used with `CZ_PRINTER_IP`.                                                                                                |
| `CZ_RECONNECT_INTERVAL_MS`     | `CLOUDZILLION_RECONNECT_INTERVAL_MS`     | No       | `5000`                     | Base SSE reconnect delay in milliseconds (`500`–`300000`; exponential backoff up to `60000`ms with jitter).                                                            |
| `CZ_HEARTBEAT_WATCHDOG_MS`     | `CLOUDZILLION_HEARTBEAT_WATCHDOG_MS`     | No       | `70000`                    | Inactivity watchdog timeout in milliseconds (`5000`–`90000`) before forcing an SSE reconnect on silent streams.                                                        |
| `CZ_HEARTBEAT_INTERVAL_MS`     | `CLOUDZILLION_HEARTBEAT_INTERVAL_MS`     | No       | `30000`                    | Interval in milliseconds (`5000`–`85000`) for optional client heartbeat POSTs when `CZ_HEARTBEAT_URL` or station config sets a heartbeat endpoint.                     |
| `CZ_HEARTBEAT_URL`             | `CLOUDZILLION_HEARTBEAT_URL`             | No       | _(none)_                   | Optional same-origin endpoint path or URL for periodic client heartbeat POSTs.                                                                                         |
| `CZ_LOG_LEVEL`                 | `CLOUDZILLION_LOG_LEVEL`                 | No       | `info`                     | Log verbosity: `debug`, `info`, `warn`, or `error`.                                                                                                                    |
| `CZ_PRINTER_TIMEOUT_MS`        | `CLOUDZILLION_PRINTER_TIMEOUT_MS`        | No       | `8000`                     | Outbound raw TCP socket timeout for network printers in milliseconds (`500`–`120000`).                                                                                 |
| `CZ_MEDIA_TIMEOUT_MS`          | `CLOUDZILLION_MEDIA_TIMEOUT_MS`          | No       | `60000`                    | Timeout for local HTTP fetches and `ffmpeg` clip capture in milliseconds (`1000`–`600000`).                                                                            |
| `CZ_MAX_CONCURRENT_MEDIA_JOBS` | `CLOUDZILLION_MAX_CONCURRENT_MEDIA_JOBS` | No       | `2`                        | Maximum concurrent camera/media jobs (`1`–`16`) running in the isolated media queue.                                                                                   |
| `CZ_ALLOW_LOOPBACK_TARGETS`    | `CLOUDZILLION_ALLOW_LOOPBACK_TARGETS`    | No       | `false`                    | Allows `127.0.0.1` / `localhost` targets for local mock testing. Keep `false` in production.                                                                           |
| `CZ_ALLOW_NON_LAN_TARGETS`     | `CLOUDZILLION_ALLOW_NON_LAN_TARGETS`     | No       | `false`                    | Allows non-RFC-1918 targets outside the local private network. Keep `false` unless routed across private subnets/VPNs.                                                 |
| `CZ_RELAY_VERSION`             | `CLOUDZILLION_RELAY_VERSION`             | No       | `package.json` version     | Optional version string override (also injected at build time for standalone binaries).                                                                                |

---

## Native Installation (Linux systemd / macOS launchd)

If you prefer running a standalone binary without Docker on Ubuntu, Debian, or macOS:

```bash
curl -sSL https://raw.githubusercontent.com/cloudzillion/relay/main/scripts/install.sh | bash -s -- \
  --station-id=YOUR_STATION_ID \
  --key=YOUR_STATION_KEY \
  --server-url=https://cloudzillion.com
```

> Install `ffmpeg` (`sudo apt install ffmpeg` on Ubuntu/Debian or `brew install ffmpeg` on macOS) if you plan to use `CAMERA_CLIP` with a native binary. If `ffmpeg` is not installed, printing, snapshots, and `LAN_PROBE` continue operating normally and `CAMERA_CLIP` reports `DEPENDENCY_MISSING`.

---

## Local Development & Verification

### Prerequisites

- Node.js 20+
- npm

### Setup & Build

```bash
git clone https://github.com/cloudzillion/relay.git
cd relay
npm install

# Compile TypeScript
npm run compile

# Development mode (hot reload)
npm run dev

# Build standalone binary (Node SEA)
npm run build
```

---

## Troubleshooting

### macOS: Docker Desktop "Local Network" Permission

On macOS Sequoia (15+) and newer, Docker Desktop must be granted **Local Network** access or outbound connections to `192.168.x.x` / `10.x.x.x` printers and cameras will fail with `EHOSTUNREACH` or `ETIMEDOUT`:

1. Open **System Settings → Privacy & Security → Local Network**.
2. Enable the toggle for **Docker Desktop** (and **Terminal** / **iTerm** if running natively).
3. Restart Docker Desktop and trigger a **Test Print** or **`LAN_PROBE`** from the dashboard.

### Windows 11: Windows Defender Firewall & LAN Access

- Ensure your store Ethernet/Wi-Fi network profile is set to **Private** (not Public) in **Settings → Network & internet**.
- Ensure **Docker Desktop** is allowed through Windows Defender Firewall for Private networks.
- Verify the printer is reachable from PowerShell:
  ```powershell
  Test-NetConnection -ComputerName 192.168.0.102 -Port 9100
  ```

### Star TSP100IV vs. Epson TM-U220B (Port `9100` & Emulation)

- Both printers listen on raw TCP port **`9100`** by default.
- **Epson TM-U220B (Impact Dot-Matrix):** Uses **`escpos`** protocol (`ESC @` initialize, `ESC d` feed, `GS V 66 0` partial cut).
- **Star TSP100IV (Thermal Receipt):** Set protocol to **`starprnt`** (or **`star_line`**) when the printer is in native StarPRNT / Star Line Mode (uses `ESC d 2` feed-and-cut). If the TSP100IV has been switched to ESC/POS emulation mode in its web/utility configuration, select **`escpos`** in the dashboard.
- If a Star printer prints text cleanly but does not cut paper (or prints stray characters), check whether its protocol profile in the dashboard matches the printer's active emulation mode.

### Using `LAN_PROBE` & Logs

- Run a `LAN_PROBE` diagnostic from the dashboard to verify whether the container can reach each printer's `IP:9100` or camera HTTP/RTSP endpoint and inspect exact error codes (`ECONNREFUSED`, `ETIMEDOUT`, `EHOSTUNREACH`).
- Enable verbose logging temporarily with `-e CZ_LOG_LEVEL=debug` to inspect live SSE config syncs, resolved target routes, byte counts, and ACK delivery.

---

## License

MIT © Cloudzillion
