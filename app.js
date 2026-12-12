/* Робот-пылесос: пульт управления реального робота (Libos / Mamibot EXVAC680S)
 * Режим симуляции удалён — приложение работает только с реальным роботом через локальный мост.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TAU = Math.PI * 2;
  const logs = [];

  // ---------- Соединение с мостом ----------
  const conn = {
    url: 'http://localhost:8765',
    connected: false,
    telemetry: {},
    device: null,
    adapter: '',
    poll: null,
    mapData: null
  };

  // ---------- Журнал ----------
  function log(msg) {
    const t = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    logs.unshift({ t, msg });
    if (logs.length > 50) logs.pop();
    $('logList').innerHTML = logs.map((e) => `<li><time>${e.t}</time><span>${e.msg}</span></li>`).join('');
  }

  // ---------- HTTP-запросы к мосту ----------
  async function bridgeCall(path, body) {
    const base = conn.url.trim().replace(/\/+$/, '');
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  async function sendLive(action, params = {}) {
    if (!conn.connected) { log('Нет подключения к мосту'); return; }
    try {
      await bridgeCall('/api/command', Object.assign({ action }, params));
      const extra = params.dir ? ` (${params.dir})` : '';
      log('Команда отправлена: ' + action + extra);
      await pollLive();
    } catch (e) { log('Ошибка команды: ' + e.message); }
  }

  // ---------- Применение статуса робота к UI ----------
  function applyLiveStatus(s) {
    const was = conn.connected;
    conn.connected = !!s.connected;
    conn.adapter = s.adapter || conn.adapter;
    conn.device = s.device || conn.device;
    const t = s.telemetry || {};
    conn.telemetry = t;

    const charging = !!t.batteryCharging || /charg|pile/i.test(String(t.state || ''));
    const cleaning = /cleaning|spot|perimeter|AutoClean|EdgeClean|SpotClean|RoomClean|SelectClean|MopClean|SmartClean|ZmodeClean|Planning|Relocation|DirectionControl|BackCharging/i.test(String(t.state || ''));

    let text = t.stateText || '—', cls = '';
    if (!conn.connected) { text = t.stateText || 'Нет связи'; cls = 'low'; }
    else if (charging) { text = '⚡ ' + text; cls = 'charging'; }
    else if (cleaning) cls = 'running';

    $('statusText').textContent = text;
    $('statusPill').className = 'status-pill' + (cls ? ' ' : '') + cls;

    $('btnPower').textContent = cleaning ? '⏸ Пауза' : '▶ Включить уборку';
    $('btnPower').classList.toggle('paused', cleaning);
    $('btnDock').classList.toggle('active', /BackCharging|return/i.test(String(t.state || '')));

    $('liveDevice').textContent = conn.connected
      ? (conn.device && conn.device.name) || 'Робот подключён' : 'Робот не подключён';
    $('liveAdapter').textContent = conn.adapter || '—';
    $('liveCard').classList.toggle('online', conn.connected);
    $('liveState').textContent = t.stateText || '—';
    $('liveBattery').textContent = t.battery != null ? t.battery + '%' : '—';
    $('liveBatteryBar').style.width = (t.battery != null ? t.battery : 0) + '%';
    $('liveBatteryBar').classList.toggle('low', t.battery != null && t.battery < 18);
    const age = t.lastUpdate ? Math.max(0, Math.round(Date.now() / 1000 - t.lastUpdate)) : null;
    $('liveUpdated').textContent = age == null ? '—' :
      age < 5 ? 'только что' : age < 60 ? age + ' с назад' : Math.round(age / 60) + ' мин назад';
    $('liveArea').textContent = t.area != null ? t.area + ' м²' : '—';
    $('liveExtra').textContent = t.error ? 'Ошибка робота: ' + t.error
      : conn.connected
        ? 'Робот подключён по Wi‑Fi. Команды идут через MQTT.'
        : 'Проверьте, что мост запущен и робот в сети.';
    $('liveExtra').classList.toggle('error', !!t.error);

    const cs = $('connState');
    cs.textContent = conn.connected
      ? '● Подключено: ' + ((conn.device && conn.device.name) || 'робот') : 'Не подключено';
    cs.className = 'conn-state' + (conn.connected ? ' on' : t.error ? ' err' : '');
    if (was !== conn.connected) log(conn.connected ? 'Робот подключён' : 'Связь с роботом потеряна');

    if (t.mapData && t.mapData !== conn.mapData) {
      conn.mapData = t.mapData;
      renderLiveMap(t.mapData);
    }
  }

  function formatDuration(sec) {
    const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  async function pollLive() {
    try {
      applyLiveStatus(await bridgeCall('/api/status'));
    } catch (e) {
      conn.connected = false;
      $('connState').textContent = 'Нет связи: ' + e.message;
      $('connState').className = 'conn-state err';
      $('statusText').textContent = 'Мост недоступен';
      $('liveCard').classList.remove('online');
    }
  }

  async function connectLive() {
    $('connState').textContent = 'Подключение…';
    try {
      const s = await bridgeCall('/api/status');
      applyLiveStatus(s);
      if (!s.connected) throw new Error((s.telemetry && s.telemetry.error) || 'Робот не подключён к мосту');
      if (conn.poll) clearInterval(conn.poll);
      conn.poll = setInterval(pollLive, 2000);
      log('Подключено к ' + ((s.device && s.device.name) || 'роботу'));
    } catch (e) {
      $('connState').textContent = 'Ошибка: ' + e.message;
      $('connState').className = 'conn-state err';
      log('Не удалось подключиться: ' + e.message);
    }
  }

  // ---------- Карта робота (из MAP_ топика) ----------
  function ctxFill(c, color, x, y, w, h) { c.fillStyle = color; c.fillRect(x, y, w, h); }

  function renderLibosMap(m) {
    const w = Number(m.width), h = Number(m.height);
    const res = Number(m.resolution || 20);
    const origin = m.origin || [0, 0];
    const grid = Uint8Array.from(atob(m.grid), (ch) => ch.charCodeAt(0));
    const cell = 22;
    const cv = $('liveMap');
    cv.width = w * cell; cv.height = h * cell;
    const c = cv.getContext('2d');
    c.fillStyle = '#0e1721'; c.fillRect(0, 0, cv.width, cv.height);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const v = grid[y * w + x] || 0;
      ctxFill(c, v === 1 ? '#2b3644' : '#152733', x * cell, y * cell, cell, cell);
      if (v === 1) ctxFill(c, 'rgba(255,255,255,.06)', x * cell, y * cell, cell, 2);
    }
    const px = (p) => [((p[0] - origin[0]) / res) * cell, ((p[1] - origin[1]) / res) * cell];
    if (m.trail && m.trail.length > 1) {
      c.strokeStyle = 'rgba(56,214,192,.85)'; c.lineWidth = 2; c.beginPath();
      m.trail.forEach((p, i) => { const q = px(p); i ? c.lineTo(q[0], q[1]) : c.moveTo(q[0], q[1]); });
      c.stroke();
    }
    if (m.robot) {
      const p = px(m.robot);
      c.fillStyle = '#ff6b6b'; c.beginPath(); c.arc(p[0], p[1], 6, 0, TAU); c.fill();
    }
    $('liveMapInfo').textContent = `${w}×${h} · ${(m.trail || []).length} точек`;
  }

  async function renderLiveMap(b64) {
    try {
      if (b64.trim().startsWith('{')) { renderLibosMap(JSON.parse(b64)); return; }
      const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate'));
      const buf = await new Response(stream).arrayBuffer();
      const data = JSON.parse(new TextDecoder('utf-8').decode(buf));
      const w = Number(data.MapWidth), h = Number(data.MapHigh), scale = 4;
      if (!w || !h || !data.MapData) return;
      const bytes = Uint8Array.from(atob(data.MapData), (c) => c.charCodeAt(0));
      const small = document.createElement('canvas');
      small.width = w; small.height = h;
      const sctx = small.getContext('2d');
      const img = sctx.createImageData(w, h);
      for (let i = 0; i < w * h; i++) {
        const byte = bytes[i >> 2] || 0;
        const v = ((byte >> ((3 - (i & 3)) * 2)) & 3) * 85;
        const p = i * 4;
        img.data[p] = Math.round(18 + v * 0.92);
        img.data[p + 1] = Math.round(48 + v * 0.80);
        img.data[p + 2] = Math.round(70 + v * 0.72);
        img.data[p + 3] = v >= 255 ? 45 : 240;
      }
      sctx.putImageData(img, 0, 0);
      const cv = $('liveMap');
      cv.width = w * scale; cv.height = h * scale;
      const c = cv.getContext('2d');
      c.imageSmoothingEnabled = false;
      c.fillStyle = '#0a1219'; c.fillRect(0, 0, cv.width, cv.height);
      c.drawImage(small, 0, 0, cv.width, cv.height);
      const ox = data.MapOrigin[0], oy = data.MapOrigin[1], res = Number(data.MapResolution || 1);
      const virt = (x, y) => [(ox + x * 2 * res) * scale, (oy + y * 2 * res) * scale];
      const charger = virt(data.ChargerPoint[0], data.ChargerPoint[1]);
      if (data.PointData) {
        const pts = Uint8Array.from(atob(data.PointData), (ch) => ch.charCodeAt(0));
        const path = [charger];
        for (let i = 0; i + 3 < pts.length; i += 4) {
          path.push(virt(pts[i] | (pts[i + 1] << 8), pts[i + 2] | (pts[i + 3] << 8)));
        }
        c.strokeStyle = 'rgba(56,214,192,.85)'; c.lineWidth = 2; c.beginPath();
        path.forEach((p, i) => (i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1])));
        c.stroke();
        const pos = path[path.length - 1];
        c.fillStyle = '#ff6b6b'; c.beginPath(); c.arc(pos[0], pos[1], 6, 0, TAU); c.fill();
      }
      c.fillStyle = '#7ce8a0'; c.beginPath(); c.arc(charger[0], charger[1], 6, 0, TAU); c.fill();
      const rooms = (data.room_zone_info || []).map((r) => r.room_name || r.room_id).filter(Boolean);
      $('liveMapInfo').textContent = `${cv.width}×${cv.height}${rooms.length ? ' · ' + rooms.join(', ') : ''}`;
    } catch (e) {
      $('liveMapInfo').textContent = 'Карта недоступна: ' + e.message;
      log('Не удалось отобразить карту: ' + e.message);
    }
  }

  // ---------- Ручное управление ----------
  const keys = new Set();
  let manualActive = false;

  function manualStart() {
    if (!conn.connected) { log('Нет подключения к роботу'); return; }
    manualActive = true;
    sendLive('rc_start');
    log('Ручное управление включено');
  }

  function manualMove(dir) {
    if (!manualActive || !conn.connected) return;
    sendLive('rc_move', { dir });
  }

  function manualEnd() {
    if (!manualActive) return;
    manualActive = false;
    sendLive('rc_end');
    log('Ручное управление выключено');
  }

  // ---------- Кнопки ----------
  $('btnConnect').addEventListener('click', () => {
    conn.url = $('bridgeUrl').value.trim() || 'http://localhost:8765';
    if (conn.poll) { clearInterval(conn.poll); conn.poll = null; }
    connectLive();
  });

  $('btnLocate').addEventListener('click', () => sendLive('find'));

  $('btnRefresh').addEventListener('click', () => {
    sendLive('raw', { cmd: 39, value: 1 });
    log('Запрос новых данных с робота');
  });

  $('btnPower').addEventListener('click', () => {
    if (!conn.connected) { log('Нет подключения к роботу'); return; }
    manualEnd();
    const cleaning = /cleaning|spot|perimeter/i.test(String(conn.telemetry.state || ''));
    sendLive(cleaning ? 'pause' : 'start');
  });

  $('btnStop').addEventListener('click', () => {
    if (!conn.connected) { log('Нет подключения к роботу'); return; }
    sendLive('stop');
    manualEnd();
  });

  $('btnDock').addEventListener('click', () => {
    if (!conn.connected) { log('Нет подключения к роботу'); return; }
    sendLive('dock');
    manualEnd();
  });

  document.querySelectorAll('.mode-btn').forEach((b) => b.addEventListener('click', () => {
    if (!conn.connected) { log('Нет подключения к роботу'); return; }
    manualEnd();
    const liveCmd = { auto: 'start', spot: 'spot', perimeter: 'edge' }[b.dataset.mode];
    if (liveCmd) sendLive(liveCmd);
    else log('Режим не поддерживается прошивкой');
  }));

  // Ручное управление — кнопки на экране (D-pad)
  document.querySelectorAll('.dp-btn').forEach((b) => {
    const start = (e) => {
      e.preventDefault();
      if (b.dataset.dir === 'stop') { manualEnd(); return; }
      manualStart();
      manualMove(b.dataset.dir);
    };
    const end = (e) => { e.preventDefault(); manualEnd(); };
    b.addEventListener('mousedown', start);
    b.addEventListener('mouseup', end);
    b.addEventListener('mouseleave', end);
    b.addEventListener('touchstart', (e) => { e.preventDefault(); start(e); }, { passive: false });
    b.addEventListener('touchend', (e) => { e.preventDefault(); end(e); }, { passive: false });
  });

  // Ручное управление — клавиатура
  window.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' ', 'w', 'a', 's', 'd'].includes(k)) e.preventDefault();
    if (keys.has(k)) return;
    keys.add(k);
    if (k === ' ') { manualEnd(); return; }
    const dirMap = { arrowup: 'up', w: 'up', arrowdown: 'down', s: 'down', arrowleft: 'left', a: 'left', arrowright: 'right', d: 'right' };
    const dir = dirMap[k];
    if (dir) { manualStart(); manualMove(dir); }
  });
  window.addEventListener('keyup', (e) => {
    const k = e.key.toLowerCase();
    keys.delete(k);
    if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'w', 'a', 's', 'd'].includes(k)) manualEnd();
  });
  window.addEventListener('blur', () => { keys.clear(); manualEnd(); });

  // ---------- Сырые команды прошивки ----------
  const RAW_CMDS = [
    { code: 1, label: 'Старт', value: 2, known: true, hint: 'Полная уборка, значение 2' },
    { code: 2, label: 'Стоп', value: 1, known: true, hint: 'Стоп (1) / на базу (2)' },
    { code: 14, label: 'Поиск', value: 1, known: true, hint: 'Звуковой сигнал' },
    ...[9, 10, 11, 12, 13, 15, 17, 19, 20, 24, 25, 26, 27, 28, 29, 33, 34, 35, 36, 37, 38, 39]
      .map((code) => ({ code, label: '№' + code, value: 1, known: false, hint: 'Служебный код прошивки ' + code }))
  ];
  const chips = $('rawChips');
  RAW_CMDS.forEach((item) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = item.label;
    b.title = `${item.code}: ${item.hint}`;
    if (item.known) b.classList.add('known');
    b.addEventListener('click', () => {
      $('rawCmd').value = String(item.code);
      $('rawValue').value = String(item.value);
    });
    chips.appendChild(b);
  });
  $('btnRaw').addEventListener('click', () => {
    const cmd = Number($('rawCmd').value);
    const value = Number($('rawValue').value);
    if (!Number.isFinite(cmd) || !Number.isFinite(value)) return;
    sendLive('raw', { cmd, value });
  });

  // ---------- Запуск ----------
  log('Пульт готов. Подключитесь к мосту.');
})();
