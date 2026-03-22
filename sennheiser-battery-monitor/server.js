/**
 * Sennheiser EW-D / EW-DP Battery Monitor
 * Node.js BLE backend using @abandonware/noble + WebSocket + Express
 *
 * Protocol notes for Sennheiser EW-D/EW-DP:
 * - Primary connection: BLE (used by Smart Assist mobile app)
 * - Standard Battery Service UUID:  0x180F  (char 0x2A19 = battery %)
 * - Sennheiser may use proprietary UUIDs on top — discovery mode logs all
 *   found services so you can identify the right characteristic in the field.
 * - EW-D/EW-DP advertise under names like: "EW-D SKM", "SKM EW-D", "EW-DP SKM", etc.
 */

'use strict';

const express   = require('express');
const http      = require('http');
const { WebSocketServer } = require('ws');
const path      = require('path');
let   noble;

// ── BLE UUIDs ──────────────────────────────────────────────────────────────
// Standard Bluetooth SIG Battery Service
const STD_BATTERY_SERVICE    = '180f';
const STD_BATTERY_CHAR       = '2a19';

// Sennheiser Smart Assist uses proprietary services. These UUIDs are NOT
// publicly documented; the server logs all discovered UUIDs in discovery mode
// so you can identify them with a BLE sniffer (e.g. nRF Sniffer + Wireshark).
// If you discover the real UUIDs, add them here:
const SENNHEISER_SERVICE_UUID = null;   // e.g. 'ab12...' once known
const SENNHEISER_BATTERY_CHAR = null;   // e.g. 'cd34...' once known

// Device name prefixes that Sennheiser EW-D / EW-DP advertise
const SENNHEISER_NAME_PREFIXES = [
  'ew-d', 'ew-dp', 'skm ew', 'sk ew', 'sennheiser', 'ew d', 'ew dp'
];

// ── Configuration ──────────────────────────────────────────────────────────
const HTTP_PORT        = process.env.PORT || 3000;
const SCAN_RESTART_MS  = 10_000;   // restart scan after this idle period
const POLL_INTERVAL_MS = 30_000;   // re-read battery every 30 s
const DISCOVERY_MODE   = process.env.DISCOVERY === '1';  // log ALL BLE devices

// ── State ──────────────────────────────────────────────────────────────────
/** @type {Map<string, DeviceState>} keyed by peripheral.id */
const devices = new Map();

/**
 * @typedef {Object} DeviceState
 * @property {string}   id
 * @property {string}   name
 * @property {number}   rssi
 * @property {number|null} battery   0-100 or null if unknown
 * @property {string}   status       'scanning'|'connecting'|'connected'|'error'
 * @property {string[]} discoveredServices
 * @property {Object}   peripheral   noble peripheral handle
 * @property {ReturnType<typeof setInterval>|null} pollTimer
 */

// ── Express + HTTP + WebSocket ─────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);
const wss    = new WebSocketServer({ server });

app.use(express.static(path.join(__dirname, 'public')));

/** Broadcast JSON message to all connected WebSocket clients */
function broadcast(msg) {
  const data = JSON.stringify(msg);
  wss.clients.forEach(client => {
    if (client.readyState === 1 /* OPEN */) client.send(data);
  });
}

/** Send current device list snapshot to a single client */
function sendSnapshot(ws) {
  ws.send(JSON.stringify({
    type: 'snapshot',
    devices: devicesPayload()
  }));
}

function devicesPayload() {
  return Array.from(devices.values()).map(d => ({
    id:      d.id,
    name:    d.name,
    rssi:    d.rssi,
    battery: d.battery,
    status:  d.status,
    discoveredServices: d.discoveredServices
  }));
}

wss.on('connection', ws => {
  console.log('[WS] client connected');
  sendSnapshot(ws);

  ws.on('message', raw => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'refresh') refreshDevice(msg.id);
    } catch { /* ignore */ }
  });
});

// ── Noble BLE ──────────────────────────────────────────────────────────────
function initNoble() {
  try {
    noble = require('@abandonware/noble');
  } catch (err) {
    console.error('[BLE] Failed to load @abandonware/noble:', err.message);
    console.error('      Run: npm install   inside sennheiser-battery-monitor/');
    broadcast({ type: 'error', message: 'BLE module not installed. Run npm install.' });
    return;
  }

  noble.on('stateChange', state => {
    console.log('[BLE] adapter state:', state);
    broadcast({ type: 'ble_state', state });

    if (state === 'poweredOn') {
      startScan();
    } else {
      noble.stopScanning();
    }
  });

  noble.on('discover', onDiscover);
}

function startScan() {
  console.log('[BLE] starting scan…');
  broadcast({ type: 'scanning', active: true });
  // scan for all devices (empty array = all UUIDs)
  noble.startScanning([], true /* allow duplicates for RSSI updates */);
}

/** Called for every BLE advertisement received */
function onDiscover(peripheral) {
  const localName = (peripheral.advertisement.localName || '').toLowerCase();
  const id        = peripheral.id;

  const isSennheiser = SENNHEISER_NAME_PREFIXES.some(p => localName.startsWith(p))
    || localName.includes('sennheiser');

  if (!isSennheiser && !DISCOVERY_MODE) return;

  if (DISCOVERY_MODE && !isSennheiser) {
    // In discovery mode, log ALL devices but don't add to map
    console.log(`[DISC] ${peripheral.advertisement.localName || '<no name>'} | ${id} | RSSI ${peripheral.rssi}`);
    return;
  }

  const displayName = peripheral.advertisement.localName || `Sennheiser ${id.slice(0, 8)}`;

  if (devices.has(id)) {
    // Update RSSI only if already known
    devices.get(id).rssi = peripheral.rssi;
    broadcast({ type: 'rssi', id, rssi: peripheral.rssi });
    return;
  }

  console.log(`[BLE] Found Sennheiser device: ${displayName} (${id}) RSSI ${peripheral.rssi}`);

  /** @type {DeviceState} */
  const device = {
    id,
    name:               displayName,
    rssi:               peripheral.rssi,
    battery:            null,
    status:             'connecting',
    discoveredServices: [],
    peripheral,
    pollTimer:          null
  };
  devices.set(id, device);
  broadcast({ type: 'device_found', device: devEntry(device) });

  connectDevice(device);
}

function devEntry(d) {
  return { id: d.id, name: d.name, rssi: d.rssi, battery: d.battery, status: d.status, discoveredServices: d.discoveredServices };
}

/** Connect and discover battery characteristic */
async function connectDevice(device) {
  const { peripheral } = device;

  peripheral.on('disconnect', () => {
    console.log(`[BLE] ${device.name} disconnected`);
    clearInterval(device.pollTimer);
    device.status  = 'scanning';
    device.battery = null;
    broadcast({ type: 'device_update', device: devEntry(device) });
    // Try reconnecting after a short delay
    setTimeout(() => connectDevice(device), 5000);
  });

  try {
    device.status = 'connecting';
    broadcast({ type: 'device_update', device: devEntry(device) });

    await new Promise((res, rej) => {
      peripheral.connect(err => err ? rej(err) : res());
    });

    console.log(`[BLE] Connected to ${device.name}`);
    device.status = 'connected';

    // ── Discover all services + characteristics ──────────────────────────
    const { services } = await new Promise((res, rej) => {
      peripheral.discoverAllServicesAndCharacteristics((err, svcs, chars) => {
        err ? rej(err) : res({ services: svcs, characteristics: chars });
      });
    });

    // Log all discovered services for identification
    device.discoveredServices = services.map(s => s.uuid);
    console.log(`[BLE] ${device.name} services: ${device.discoveredServices.join(', ')}`);
    broadcast({ type: 'device_update', device: devEntry(device) });

    // ── Try to find battery characteristic ───────────────────────────────
    const batteryChar = findBatteryCharacteristic(services);

    if (batteryChar) {
      console.log(`[BLE] ${device.name}: battery characteristic found (${batteryChar.uuid})`);
      await readBattery(device, batteryChar);
      subscribeBattery(device, batteryChar);

      // Periodic poll fallback (some devices don't send notifications)
      device.pollTimer = setInterval(() => readBattery(device, batteryChar), POLL_INTERVAL_MS);
    } else {
      console.warn(`[BLE] ${device.name}: no battery characteristic found in standard service.`);
      console.warn(`      Discovered services: ${device.discoveredServices.join(', ')}`);
      console.warn('      Set DISCOVERY=1 env var and use nRF Connect app to identify proprietary UUIDs.');
      device.status = 'connected';
      broadcast({ type: 'device_update', device: devEntry(device) });
    }

  } catch (err) {
    console.error(`[BLE] ${device.name} connection error:`, err.message);
    device.status = 'error';
    broadcast({ type: 'device_update', device: devEntry(device) });
    setTimeout(() => connectDevice(device), 10_000);
  }
}

/**
 * Search discovered services for a battery characteristic.
 * Priority:
 *   1. Sennheiser proprietary (if UUIDs known)
 *   2. Standard BLE Battery Service 0x180F / char 0x2A19
 */
function findBatteryCharacteristic(services) {
  // 1. Proprietary Sennheiser service (fill in once discovered)
  if (SENNHEISER_SERVICE_UUID && SENNHEISER_BATTERY_CHAR) {
    const svc = services.find(s => s.uuid === SENNHEISER_SERVICE_UUID);
    if (svc) {
      const c = svc.characteristics.find(c => c.uuid === SENNHEISER_BATTERY_CHAR);
      if (c) return c;
    }
  }

  // 2. Standard Battery Service
  const batSvc = services.find(s => s.uuid === STD_BATTERY_SERVICE);
  if (batSvc) {
    return batSvc.characteristics.find(c => c.uuid === STD_BATTERY_CHAR) || null;
  }

  return null;
}

/** One-shot battery level read */
async function readBattery(device, characteristic) {
  return new Promise(resolve => {
    characteristic.read((err, data) => {
      if (err) {
        console.error(`[BLE] ${device.name} battery read error:`, err.message);
        return resolve();
      }
      device.battery = parseBatteryData(data, characteristic.uuid);
      console.log(`[BLE] ${device.name} battery: ${device.battery}%`);
      broadcast({ type: 'battery', id: device.id, battery: device.battery });
      resolve();
    });
  });
}

/** Subscribe to battery notifications (if supported by the characteristic) */
function subscribeBattery(device, characteristic) {
  if (!characteristic.properties.includes('notify') &&
      !characteristic.properties.includes('indicate')) return;

  characteristic.subscribe(err => {
    if (err) return console.warn(`[BLE] ${device.name} subscribe error:`, err.message);
    console.log(`[BLE] ${device.name}: subscribed to battery notifications`);
  });

  characteristic.on('data', data => {
    device.battery = parseBatteryData(data, characteristic.uuid);
    console.log(`[BLE] ${device.name} battery notification: ${device.battery}%`);
    broadcast({ type: 'battery', id: device.id, battery: device.battery });
  });
}

/**
 * Parse raw BLE battery data.
 * Standard 0x2A19: single byte 0-100.
 * Sennheiser proprietary: unknown — extend this function once UUIDs are identified.
 */
function parseBatteryData(data, charUuid) {
  if (charUuid === STD_BATTERY_CHAR) {
    return Math.min(100, Math.max(0, data[0]));
  }
  // Proprietary: return raw first byte as percentage (update when known)
  return Math.min(100, Math.max(0, data[0]));
}

/** Manual refresh triggered from frontend */
async function refreshDevice(id) {
  const device = devices.get(id);
  if (!device || device.status !== 'connected') return;

  const { services } = await new Promise(res =>
    device.peripheral.discoverAllServicesAndCharacteristics(
      (err, svcs) => res({ services: svcs || [] })
    )
  ).catch(() => ({ services: [] }));

  const char = findBatteryCharacteristic(services);
  if (char) await readBattery(device, char);
}

// ── Scan watchdog — restart if nothing found ───────────────────────────────
setInterval(() => {
  if (!noble) return;
  try {
    noble.stopScanning();
    setTimeout(startScan, 500);
  } catch { /* adapter might be off */ }
}, SCAN_RESTART_MS);

// ── Boot ───────────────────────────────────────────────────────────────────
server.listen(HTTP_PORT, () => {
  console.log(`\n🎤  Sennheiser Battery Monitor`);
  console.log(`    http://localhost:${HTTP_PORT}`);
  console.log(`    Discovery mode: ${DISCOVERY_MODE ? 'ON (logging ALL BLE devices)' : 'OFF'}`);
  console.log(`    Watching for devices advertising: ${SENNHEISER_NAME_PREFIXES.join(', ')}\n`);
  initNoble();
});
