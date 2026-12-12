/*
 * Локальный мост для веб-пульта робота-пылесоса.
 *   ADAPTER=weback node bridge/server.js        -> реальный Mamibot / WeBack (по умолчанию)
 *   ADAPTER=mock node bridge/server.js          -> тестовый адаптер без железа
 *   PORT=8765 — порт (по умолчанию 8765)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8765);
const ADAPTER = (process.env.ADAPTER || 'weback').toLowerCase();

const robot = ADAPTER === 'mock'
  ? require('./adapters/mock')()
  : ADAPTER === 'libos'
    ? require('./adapters/libos')()
    : require('./adapters/weback')();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};
const ALLOWED = new Set(['index.html', 'style.css', 'app.js']);

function send(res, code, data, type) {
  const body = Buffer.isBuffer(data) ? data : (typeof data === 'string' ? data : JSON.stringify(data));
  res.writeHead(code, {
    'Content-Type': type || (typeof data === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8'),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 10000) reject(new Error('Слишком большой запрос'));
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(new Error('Некорректный JSON')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') return send(res, 204, '');

  try {
    if (url.pathname === '/api/status') {
      return send(res, 200, Object.assign({ adapter: robot.name, serverTime: Date.now() }, await robot.status()));
    }

    if (url.pathname === '/api/command' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.action) return send(res, 400, { ok: false, error: 'Не указано действие' });
      try {
        const result = await robot.command(body);
        return send(res, 200, Object.assign({ ok: true }, result));
      } catch (e) {
        return send(res, 502, { ok: false, error: e.message });
      }
    }

    // раздаём только файлы приложения
    let file = url.pathname === '/' ? '/robot-vacuum/index.html' : url.pathname;
    const name = path.basename(file);
    if (!ALLOWED.has(name)) return send(res, 404, 'Not found');
    const full = path.join(ROOT, name);
    if (!fs.existsSync(full)) return send(res, 404, 'Not found');
    return send(res, 200, fs.readFileSync(full), MIME[path.extname(full)] || 'application/octet-stream');
  } catch (e) {
    return send(res, 500, { ok: false, error: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`Мост робота-пылесоса: http://localhost:${PORT} (адаптер: ${robot.name})`);
  console.log('Интерфейс: http://localhost:' + PORT + '/');
});

process.on('SIGINT', () => { robot.close(); server.close(); process.exit(0); });
