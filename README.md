# Sennheiser Battery Monitor

Real-time battery status webapp for **Sennheiser EW-D / EW-DP** wireless transmitters via Bluetooth Low Energy.

## Architecture

```
Browser (WebSocket client)
        ↕  ws://localhost:3000
Node.js server (express + ws)
        ↕  BLE (@abandonware/noble)
Sennheiser EW-D / EW-DP transmitter
```

## Requirements

- **Node.js** ≥ 16
- **Linux** with BlueZ (recommended) **or** macOS with Bluetooth enabled
- On Linux: run with `sudo` or grant raw Bluetooth permissions to Node (see below)
- Sennheiser EW-D or EW-DP transmitter powered on and within ~10 m

## Installation

```bash
cd sennheiser-battery-monitor
npm install
```

### Linux: grant BLE permissions without sudo

```bash
sudo setcap cap_net_raw+eip $(eval readlink -f `which node`)
```

## Usage

```bash
npm start
# then open http://localhost:3000
```

The server scans continuously. Transmitters appear automatically when discovered.

### Discovery mode

If no battery data appears, enable discovery mode to log **all** BLE devices and their service UUIDs:

```bash
DISCOVERY=1 npm start
```

Then use **nRF Connect** (iOS/Android/Desktop) to browse the connected transmitter and identify which service/characteristic holds battery data. Update `SENNHEISER_SERVICE_UUID` and `SENNHEISER_BATTERY_CHAR` in `server.js`.

## Protocol notes for EW-D / EW-DP

| Feature | Detail |
|---------|--------|
| BLE stack | Bluetooth Low Energy (BLE 4.x+) |
| Standard Battery Service | UUID `0x180F`, characteristic `0x2A19` (single byte 0–100 %) |
| Sennheiser proprietary | **UUIDs not publicly documented** — discoverable via nRF Connect |
| Smart Assist app | Uses BLE to read battery, RF level, transmitter name |
| Notifications | Supported if characteristic has `notify` property |

### Why proprietary UUIDs may be needed

Sennheiser's Smart Assist mobile app communicates over BLE using custom GATT services. The UUIDs are not published in Sennheiser's public developer documentation. This server tries the standard Battery Service first; if the transmitter does not expose it, you will need to:

1. Connect with **nRF Connect** (free app) while the transmitter is on
2. Browse all services and characteristics
3. Look for a characteristic whose value changes as you change battery level
4. Note the UUID and add it to `server.js` as `SENNHEISER_SERVICE_UUID` / `SENNHEISER_BATTERY_CHAR`

### Alternative: SSC REST API (EW-DX only)

EW-DX receivers expose a documented REST API (SSCv2 / OpenAPI 1.7) over your local network:

```
GET https://<receiver-ip>/api/...
```

See: https://docs.cloud.sennheiser.com/en-us/api-docs/

## Custom port

```bash
PORT=8080 npm start
```
