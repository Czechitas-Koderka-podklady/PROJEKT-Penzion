'use strict';

// ── WebSocket connection ───────────────────────────────────────────────────
const WS_URL = `ws://${location.host}`;
let ws;
let reconnectTimer = null;

const CIRCUMFERENCE = 314.159; // 2π × 50 (SVG ring radius)

// ── DOM refs ──────────────────────────────────────────────────────────────
const bleIndicator  = document.getElementById('ble-indicator');
const bleLabel      = document.getElementById('ble-label');
const wsIndicator   = document.getElementById('ws-indicator');
const wsLabel       = document.getElementById('ws-label');
const scanningBar   = document.getElementById('scanning-bar');
const emptyState    = document.getElementById('empty-state');
const deviceGrid    = document.getElementById('device-grid');
const cardTemplate  = document.getElementById('card-template');

/** @type {Map<string, HTMLElement>} */
const cardMap = new Map();

// ── WebSocket ─────────────────────────────────────────────────────────────
function connect() {
  clearTimeout(reconnectTimer);
  ws = new WebSocket(WS_URL);

  ws.onopen = () => {
    setWsStatus('connected');
  };

  ws.onclose = () => {
    setWsStatus('disconnected');
    reconnectTimer = setTimeout(connect, 3000);
  };

  ws.onerror = () => {
    setWsStatus('error');
  };

  ws.onmessage = ({ data }) => {
    try {
      handleMessage(JSON.parse(data));
    } catch { /* ignore malformed messages */ }
  };
}

function setWsStatus(status) {
  wsIndicator.className = 'indicator';
  if (status === 'connected') {
    wsIndicator.classList.add('indicator--on');
    wsLabel.textContent = 'Server: connected';
  } else if (status === 'error') {
    wsIndicator.classList.add('indicator--error');
    wsLabel.textContent = 'Server: error';
  } else {
    wsLabel.textContent = 'Server: reconnecting…';
  }
}

// ── Message handling ──────────────────────────────────────────────────────
function handleMessage(msg) {
  switch (msg.type) {
    case 'ble_state':
      updateBleState(msg.state);
      break;
    case 'scanning':
      setScanningBar(msg.active);
      break;
    case 'snapshot':
      msg.devices.forEach(upsertDevice);
      updateEmptyState();
      break;
    case 'device_found':
      upsertDevice(msg.device);
      updateEmptyState();
      break;
    case 'device_update':
      upsertDevice(msg.device);
      break;
    case 'battery':
      updateBattery(msg.id, msg.battery, msg.batteryMins);
      break;
    case 'rssi':
      updateRssi(msg.id, msg.rssi);
      break;
    case 'error':
      console.error('[Server error]', msg.message);
      break;
  }
}

function updateBleState(state) {
  bleIndicator.className = 'indicator';
  if (state === 'poweredOn') {
    bleIndicator.classList.add('indicator--on');
    bleLabel.textContent = 'BLE: on';
  } else if (state === 'poweredOff') {
    bleLabel.textContent = 'BLE: off — enable Bluetooth on the server';
  } else if (state === 'unauthorized') {
    bleIndicator.classList.add('indicator--error');
    bleLabel.textContent = 'BLE: unauthorized (run with sudo on Linux?)';
  } else {
    bleLabel.textContent = `BLE: ${state}`;
  }
}

function setScanningBar(active) {
  bleIndicator.classList.remove('indicator--off', 'indicator--scanning');
  bleIndicator.classList.add(active ? 'indicator--scanning' : 'indicator--on');
  scanningBar.classList.toggle('hidden', !active);
}

function updateEmptyState() {
  const hasDevices = deviceGrid.children.length > 0;
  emptyState.classList.toggle('hidden', hasDevices);
  deviceGrid.classList.toggle('hidden', !hasDevices);
}

// ── Device cards ──────────────────────────────────────────────────────────
function upsertDevice(device) {
  if (cardMap.has(device.id)) {
    updateCard(cardMap.get(device.id), device);
  } else {
    const card = createCard(device);
    cardMap.set(device.id, card);
    deviceGrid.appendChild(card);
  }
}

function createCard(device) {
  const clone = cardTemplate.content.cloneNode(true);
  const card  = clone.querySelector('.device-card');
  card.dataset.id = device.id;

  card.querySelector('.refresh-btn').dataset.id = device.id;
  card.querySelector('.refresh-btn').addEventListener('click', onRefreshClick);

  updateCard(card, device);
  return card;
}

function updateCard(card, device) {
  const isShure = device.type === 'shure';

  card.querySelector('.card-name').textContent = device.name;

  // Status badge
  const badge = card.querySelector('.status-badge');
  badge.textContent    = device.status;
  badge.dataset.status = device.status;

  // Transport badge (BLE / NET)
  const tbadge = card.querySelector('.transport-badge');
  tbadge.textContent       = isShure ? 'NET' : 'BLE';
  tbadge.dataset.transport = isShure ? 'net'  : 'ble';

  // Battery
  setBatteryDisplay(card, device.battery, isShure);

  // RSSI row: meaningful only for BLE
  const rssiRow = card.querySelector('.rssi-row');
  rssiRow.classList.toggle('hidden', isShure);
  if (!isShure) updateRssiDisplay(card, device.rssi);

  // Details panel — content differs by device type
  const summary = card.querySelector('.details-summary');
  const list    = card.querySelector('.services-list');
  list.innerHTML = '';

  if (isShure) {
    summary.textContent = 'Channel info';
    const items = [
      `Channel: ${(device.channel ?? 0) + 1}`,
      `Receiver: ${device.receiverHost ?? '—'}`,
      formatBatteryMins(device.batteryMins),
    ];
    items.forEach(text => {
      const li = document.createElement('li');
      li.textContent = text;
      list.appendChild(li);
    });
  } else {
    summary.textContent = 'Discovered BLE services';
    if (device.discoveredServices && device.discoveredServices.length) {
      device.discoveredServices.forEach(uuid => {
        const li = document.createElement('li');
        li.textContent = uuid;
        list.appendChild(li);
      });
    } else {
      const li = document.createElement('li');
      li.textContent = 'None discovered yet';
      list.appendChild(li);
    }
  }
}

// ── Battery display ───────────────────────────────────────────────────────
function setBatteryDisplay(card, pct, isShure) {
  const pctEl    = card.querySelector('.battery-pct');
  const ringFill = card.querySelector('.ring-fill');
  const barFill  = card.querySelector('.battery-fill');
  const label    = card.querySelector('.battery-label');

  if (pct == null) {
    pctEl.textContent = '—';
    ringFill.style.strokeDashoffset = CIRCUMFERENCE;
    ringFill.dataset.level = '';
    barFill.style.width    = '0%';
    barFill.dataset.level  = '';
    if (label) label.textContent = isShure ? '— / 5 bars' : 'Battery level';
    return;
  }

  const clamped = Math.min(100, Math.max(0, pct));
  const offset  = CIRCUMFERENCE - (clamped / 100) * CIRCUMFERENCE;
  const level   = clamped > 50 ? 'high' : clamped > 20 ? 'medium' : 'low';

  pctEl.textContent              = clamped;
  ringFill.style.strokeDashoffset = offset;
  ringFill.dataset.level         = level;
  barFill.style.width            = `${clamped}%`;
  barFill.dataset.level          = level;

  if (label) {
    if (isShure) {
      const bars = Math.round(clamped / 20);
      label.textContent = `${bars} / 5 bars`;
    } else {
      label.textContent = 'Battery level';
    }
  }
}

function updateBattery(id, battery, batteryMins) {
  const card = cardMap.get(id);
  if (!card) return;

  const isShure = card.querySelector('.transport-badge')?.dataset.transport === 'net';
  setBatteryDisplay(card, battery, isShure);

  if (isShure && batteryMins !== undefined) {
    updateBatteryMins(card, batteryMins);
  }
}

/** Update the "Time remaining" line in a Shure card's details list */
function updateBatteryMins(card, batteryMins) {
  const list  = card.querySelector('.services-list');
  const items = list.querySelectorAll('li');
  if (items.length >= 3) {
    items[2].textContent = formatBatteryMins(batteryMins);
  }
}

function formatBatteryMins(mins) {
  if (mins == null) return 'Time remaining: unknown';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0
    ? `Time remaining: ${h}h ${m.toString().padStart(2, '0')}min`
    : `Time remaining: ${m}min`;
}

// ── RSSI ──────────────────────────────────────────────────────────────────
function updateRssiDisplay(card, rssi) {
  card.querySelector('.rssi-value').textContent =
    rssi != null ? `${rssi} dBm` : '— dBm';
}

function updateRssi(id, rssi) {
  const card = cardMap.get(id);
  if (card) updateRssiDisplay(card, rssi);
}

// ── Refresh button ────────────────────────────────────────────────────────
function onRefreshClick(e) {
  const btn = e.currentTarget;
  const id  = btn.dataset.id;

  btn.classList.add('spinning');
  btn.disabled = true;

  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'refresh', id }));
  }

  setTimeout(() => {
    btn.classList.remove('spinning');
    btn.disabled = false;
  }, 2000);
}

// ── Boot ──────────────────────────────────────────────────────────────────
connect();
