/* Тестовый адаптер: имитирует реального робота и его карту без железа. */
const zlib = require('zlib');

function makeDemoMap() {
  const w = 72, h = 44;
  const raw = Buffer.alloc((w * h) / 4);
  const put = (x, y, v) => {
    const i = y * w + x;
    raw[i >> 2] |= v << ((3 - (i & 3)) * 2);
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const wall = x === 2 || y === 2 || x === w - 3 || y === h - 3 ||
        (x > 28 && x < 32 && y < 24) || (y > 22 && y < 26 && x > 10 && x < 28);
      put(x, y, wall ? 3 : (x + y) % 7 === 0 ? 1 : 2);
    }
  }
  const points = [];
  for (let i = 0; i < 60; i++) points.push([6 + i * 0.6, 8 + Math.sin(i / 4) * 5]);
  const pointData = Buffer.alloc(points.length * 4);
  points.forEach(([x, y], i) => {
    pointData.writeInt16LE(Math.round(x), i * 4);
    pointData.writeInt16LE(Math.round(y), i * 4 + 2);
  });
  const data = {
    MapWidth: w, MapHigh: h, MapResolution: 1, MapOrigin: [0, 0],
    MapData: raw.toString('base64'),
    PointData: pointData.toString('base64'),
    PointType: Buffer.alloc(16).toString('base64'),
    ChargerPoint: [5, 5],
    room_zone_info: [
      { room_id: 1, room_name: 'Гостиная' },
      { room_id: 2, room_name: 'Кухня' }
    ]
  };
  return zlib.deflateSync(Buffer.from(JSON.stringify(data))).toString('base64');
}

const demoMap = makeDemoMap();

module.exports = function createMockAdapter() {
  let battery = 78;
  let state = 'idle';
  let mode = 'auto';
  let area = 42.5;

  const stateText = () => ({
    idle: 'Ожидание', cleaning: 'Уборка', returning: 'Возврат на базу',
    charging: 'Зарядка', spot: 'Точечная уборка', perimeter: 'Уборка периметра',
    error: 'Ошибка'
  }[state]);

  return {
    name: 'mock',
    async status() {
      if (state === 'cleaning' || state === 'spot' || state === 'perimeter') {
        battery = Math.max(5, battery - 0.05);
        area += 0.03;
      } else if (state === 'charging') {
        battery = Math.min(100, battery + 0.4);
        if (battery >= 100) state = 'idle';
      }
      return {
        connected: true,
        device: { name: 'Mamibot EXVAC680S (демо)', model: 'mock', id: 'mock-device' },
        telemetry: {
          battery: Math.round(battery),
          state,
          stateText: stateText(),
          mode,
          area: Math.round(area * 10) / 10,
          batteryCharging: state === 'charging',
          error: null,
          mapData: demoMap
        }
      };
    },
    async command({ action }) {
      switch (action) {
        case 'start': state = 'cleaning'; mode = 'auto'; break;
        case 'pause': case 'stop': state = 'idle'; break;
        case 'spot': state = 'spot'; mode = 'spot'; break;
        case 'edge': state = 'perimeter'; mode = 'perimeter'; break;
        case 'dock': state = 'returning'; break;
        case 'find': case 'rc_start': case 'rc_move': case 'rc_end': break;
        default: return { ok: false, error: 'Неизвестная команда mock: ' + action };
      }
      return { ok: true };
    },
    close() {}
  };
};
