/* Адаптер Mamibot EXVAC680S через облако WeBack (Python-мост). */
const { spawn } = require('child_process');
const path = require('path');

module.exports = function createWebackAdapter() {
  const script = path.join(__dirname, '..', 'weback_bridge.py');
  const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const child = spawn(python, [script], { cwd: path.dirname(script), stdio: ['pipe', 'pipe', 'pipe'] });

  let latest = {
    connected: false,
    device: null,
    telemetry: { stateText: 'Подключение…', error: null }
  };
  let nextId = 1;
  const pending = new Map();
  let buffer = '';

  function resolveLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.type === 'status') {
      latest = {
        connected: !!msg.connected,
        device: msg.device || latest.device,
        telemetry: Object.assign({}, latest.telemetry, msg.telemetry || {})
      };
      // error не должен «залипать» после успешного обновления
      if (msg.telemetry && !('error' in msg.telemetry)) latest.telemetry.error = null;
    } else if (msg.type === 'result') {
      const p = pending.get(msg.id);
      if (p) {
        clearTimeout(p.timer);
        pending.delete(msg.id);
        msg.ok ? p.resolve({ ok: true }) : p.reject(new Error(msg.error || 'Команда отклонена'));
      }
    } else if (msg.type === 'fatal') {
      latest.connected = false;
      latest.telemetry = Object.assign({}, latest.telemetry, {
        stateText: 'Ошибка моста', error: msg.error
      });
    }
  }

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    lines.forEach((l) => l.trim() && resolveLine(l));
  });
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString().trim();
    if (text) process.stderr.write('[weback] ' + text + '\n');
  });
  child.on('exit', (code) => {
    latest.connected = false;
    latest.telemetry = Object.assign({}, latest.telemetry, {
      stateText: 'Мост отключён',
      error: `Python-мост завершился (код ${code}). Запустите мост и проверьте config.json.`
    });
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('Мост отключён')); }
    pending.clear();
  });

  return {
    name: 'weback',
    async status() { return latest; },
    async command(payload) {
      if (!latest.connected) throw new Error('Робот не подключён');
      const id = nextId++;
      const line = JSON.stringify(Object.assign({ type: 'command', id }, payload)) + '\n';
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('Таймаут команды (15 c)'));
        }, 15000);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(line, (err) => {
          if (err) { clearTimeout(timer); pending.delete(id); reject(err); }
        });
      });
    },
    close() { try { child.kill(); } catch {} }
  };
};
