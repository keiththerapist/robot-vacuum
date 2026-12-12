"""WeBack/Libos MQTT bridge for EXVAC680S (Libos firmware).
Talks JSON lines on stdin/stdout, same protocol as the other adapters.
"""
import sys, json, gzip, time, threading, base64
try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass
import paho.mqtt.client as mqtt

MAC = "C0-E4-34-C3-7F-5E"
BROKER = "ru.mqtt.blackvision.net"
PORT = 8011
USER = "appuser"
PASSWORD = "Blackvisionuser"
DP_APP = "DP_APP_" + MAC
APP_ONLINE_TOPIC = "APP_ON_LINE_" + MAC
APP_ONLINE_PAYLOAD = gzip.compress(bytes.fromhex(
    "0a1a0801121143302d45342d33342d43332d37462d35452201002803120408011001"))
STATE_TOPIC = "STATE_" + MAC
DP_DEV_TOPIC = "DP_DEV_" + MAC
MAP_TOPIC = "MAP_" + MAC

telemetry = {"battery": None, "state": None, "stateText": "Подключение…", "error": None}
connected = False
client = None
last_update = 0
map_trail = []


def varint(n):
    out = b""
    while True:
        b = n & 0x7F
        n >>= 7
        out += bytes([b | (0x80 if n else 0)])
        if not n:
            return out


def read_varint(data, i):
    val = 0
    shift = 0
    while i < len(data):
        b = data[i]
        i += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, i
        shift += 7
    return val, i


def fields(data):
    out = []
    i = 0
    while i < len(data):
        key, i = read_varint(data, i)
        f, wt = key >> 3, key & 7
        if wt == 0:
            v, i = read_varint(data, i)
            out.append((f, v))
        elif wt == 2:
            ln, i = read_varint(data, i)
            out.append((f, data[i:i + ln]))
            i += ln
        else:
            break
    return out


def decode_state(payload):
    try:
        raw = gzip.decompress(payload)
        top = fields(raw)
        header = b""
        bodies = []
        for f, v in top:
            if f == 1:
                header = v
            elif f == 2:
                bodies.append(v)
        ids = []
        for f, v in fields(header):
            if f == 4:
                i = 0
                while i < len(v):
                    val, i = read_varint(v, i)
                    ids.append(val)
        vals = {}
        for n, body in enumerate(bodies):
            body_fields = fields(body)
            fmap = {f: v for f, v in body_fields}
            # STATE topic: body itself carries id/value as two varints
            if isinstance(fmap.get(1), int) and isinstance(fmap.get(2), int):
                vals[fmap[1]] = fmap[2]
                continue
            # DP_DEV topic: body is Any {type_url, value{MqttMsgBody}}
            value = None
            inner = fmap.get(2)
            if isinstance(inner, int):
                value = inner
            elif isinstance(inner, bytes):
                for ff, vv in fields(inner):
                    if isinstance(vv, int):
                        value = vv
                        break
            if ids and value is not None:
                key = ids[n] if len(ids) == len(bodies) else ids[-1]
                vals[key] = value
        battery = vals.get(8, vals.get(1))
        state = vals.get(5)
        return battery, state
    except Exception:
        return None, None


def decode_map(payload):
    """Decode Libos MAP_ topic into a compact JSON payload for the web UI."""
    try:
        raw = gzip.decompress(payload)
        top = fields(raw)
        any_msg = None
        for f, v in top:
            if f == 2:
                any_msg = v
        if not any_msg:
            return None
        wrapped = None
        for f, v in fields(any_msg):
            if f == 2:
                wrapped = v
        if not wrapped:
            return None
        md = {f: v for f, v in fields(wrapped)}
        width = md.get(2)
        height = md.get(3)
        resolution = md.get(4, 20)
        grid = None
        origin = None
        pos = None
        for f, v in fields(wrapped):
            if f == 5:
                sub = {ff: vv for ff, vv in fields(v)}
                grid = sub.get(2)
                if 1 in sub:
                    o = fields(sub[1])
                    if len(o) >= 2:
                        origin = [o[0][1], o[1][1]]
            elif f == 6:
                sub = {ff: vv for ff, vv in fields(v)}
                if 2 in sub:
                    p = fields(sub[2])
                    if len(p) >= 2:
                        pos = [p[0][1], p[1][1]]
        if not grid or not width or not height:
            return None
        if pos:
            map_trail.append(pos)
            if len(map_trail) > 150:
                map_trail.pop(0)
        return json.dumps({
            "format": "libos", "width": width, "height": height,
            "resolution": resolution, "origin": origin,
            "grid": base64.b64encode(grid).decode(), "robot": pos,
            "trail": map_trail[-150:]
        }, ensure_ascii=False)
    except Exception:
        return None


def state_text(s):
    return {
        0: "Ожидание", 1: "Уборка", 2: "Пауза", 3: "Зарядка",
        4: "Ожидание", 5: "На базе / зарядка", 6: "Уборка", 7: "Уборка завершена",
        8: "Уборка", 10: "Уборка", 12: "Ожидание", 14: "Возврат на базу", 15: "Зарядка"
    }.get(s, f"Код {s}" if s is not None else "—")


def emit_status():
    t = dict(telemetry)
    t["lastUpdate"] = last_update
    if last_update and time.time() - last_update > 180:
        t["stateText"] = "Нет данных (зарядка/сон)"
    print(json.dumps({"type": "status", "connected": connected,
                      "device": {"name": "Mamibot EXVAC680S (Libos)", "model": "Libos", "id": MAC},
                      "telemetry": t}, ensure_ascii=False), flush=True)


def on_connect(c, userdata, flags, rc, props=None):
    global connected
    connected = rc == 0
    c.publish(APP_ONLINE_TOPIC, APP_ONLINE_PAYLOAD, qos=1)
    c.subscribe(STATE_TOPIC, qos=1)
    c.subscribe(DP_DEV_TOPIC, qos=1)
    c.subscribe(MAP_TOPIC, qos=0)
    emit_status()


def on_message(c, userdata, msg):
    global telemetry, last_update
    if msg.topic == MAP_TOPIC:
        mapped = decode_map(msg.payload)
        if mapped:
            telemetry["mapData"] = mapped
            last_update = time.time()
            emit_status()
        return
    bat, st = decode_state(msg.payload)
    last_update = time.time()
    # защита от ложного скачка заряда (редкий глюк decoding DP)
    if bat is not None and telemetry["battery"] is not None:
        if bat < 5 and telemetry["battery"] > 20:
            bat = None
    changed = False
    if bat is not None and bat != telemetry["battery"]:
        telemetry["battery"] = bat
        changed = True
    if st is not None and st != telemetry["state"]:
        telemetry["state"] = st
        telemetry["stateText"] = state_text(st)
        changed = True
    if changed:
        emit_status()


def send_cmd(dp, value=1):
    # Exact format captured from Libos Home app
    login = b"00000161442"
    v = varint(dp)
    header = (b"\x08\x01"
              + b"\x1a" + varint(len(login)) + login
              + b"\x22" + varint(len(v)) + v
              + b"\x28" + varint(1))
    type_url = b"type.googleapis.com/bvsdk.MqttMsgBody"
    inner = b"\x08" + varint(value)
    any_msg = (b"\x0a" + varint(len(type_url)) + type_url
               + b"\x12" + varint(len(inner)) + inner)
    msg = b"\x0a" + varint(len(header)) + header + b"\x12" + varint(len(any_msg)) + any_msg
    payload = gzip.compress(msg)
    client.publish(APP_ONLINE_TOPIC, APP_ONLINE_PAYLOAD, qos=1)
    client.publish(DP_APP, payload, qos=1).wait_for_publish(timeout=5)


def stdin_loop():
    for line in sys.stdin:
        try:
            msg = json.loads(line)
        except Exception:
            continue
        if msg.get("type") != "command":
            continue
        action = msg.get("action")
        try:
            # cmd 4 отвергается прошивкой как Invalid base control cmd.
            # spot/perimeter временно дублируют полную уборку.
            # Ручное управление: коды 33–39 — служебные коды прошивки Libos,
            # их значения могут потребовать подстройки под конкретного робота.
            cmds = {"start": (1, 2), "pause": (2, 1), "stop": (2, 1),
                    "dock": (2, 2), "spot": (1, 2), "edge": (1, 2),
                    "perimeter": (1, 2), "find": (14, 1)}
            rc_move_cmds = {"up": (36, 1), "down": (37, 1), "left": (38, 1), "right": (39, 1)}
            if action in cmds:
                send_cmd(*cmds[action])
            elif action == "rc_start":
                send_cmd(33, 1)  # включить режим ручного управления (RC)
            elif action == "rc_end":
                send_cmd(33, 0)  # выключить режим ручного управления (RC)
            elif action == "rc_move":
                direction = msg.get("dir", "stop")
                if direction in rc_move_cmds:
                    send_cmd(*rc_move_cmds[direction])
                else:
                    raise ValueError("unknown rc_move direction " + str(direction))
            elif action == "raw":
                send_cmd(int(msg.get("cmd", 1)), int(msg.get("value", 1)))
            else:
                raise ValueError("unknown action " + str(action))
            print(json.dumps({"type": "result", "id": msg.get("id"), "ok": True}), flush=True)
        except Exception as e:
            print(json.dumps({"type": "result", "id": msg.get("id"), "ok": False, "error": str(e)}), flush=True)


def status_loop():
    while True:
        time.sleep(60)
        emit_status()


def main():
    global client
    threading.Thread(target=stdin_loop, daemon=True).start()
    threading.Thread(target=status_loop, daemon=True).start()
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id="vacuum_bridge")
    client.username_pw_set(USER, PASSWORD)
    client.on_connect = on_connect
    client.on_message = on_message
    client.connect(BROKER, PORT, 30)
    client.loop_forever()


if __name__ == "__main__":
    main()
