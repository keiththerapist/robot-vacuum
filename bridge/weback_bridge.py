"""
Мост WeBack (Mamibot EXVAC680S и другие роботы под приложение WeBack).

Зависимость: pip install websocket-client
Настройка: bridge/config.json
  {
    "username": "email или телефон из приложения WeBack",
    "password": "пароль WeBack",
    "region": "7",              // код страны без + (для России 7)
    "device": "EXVAC680S"       // необязательно: часть имени робота
  }

Протокол с Node.js — JSON-строки через stdin/stdout.
ВАЖНО: «камера» в приложении WeBack — это карта LiDAR/vSLAM, а не видео.
Видеопоток через этот облачный API не передаётся; здесь отдаётся карта.
"""
import base64
import hashlib
import json
import pathlib
import ssl
import sys
import threading
import time
import urllib.request

try:
    import websocket  # websocket-client
except ImportError:
    print(json.dumps({"type": "fatal", "error":
                      "Не установлен websocket-client. Выполните: pip install websocket-client"},
                     ensure_ascii=False), flush=True)
    sys.exit(1)

HERE = pathlib.Path(__file__).resolve().parent
CONFIG_PATH = HERE / "config.json"

AUTH_URL = "https://user.grit-cloud.com/prod/oauth"
AUTH_URL_CN = "https://user.grit-cloud.cn/prod/oauth"
BASIC_AUTH = "Basic KG51bGwpOihudWxsKQ=="

STATE_TEXT = {
    "AutoClean": "Уборка", "EdgeClean": "Уборка периметра", "EdgeDetect": "Обнаружение края",
    "SpotClean": "Точечная уборка", "RoomClean": "Уборка комнаты", "SelectClean": "Уборка комнат",
    "MopClean": "Влажная уборка", "SmartClean": "Умная уборка", "ZmodeClean": "Зонная уборка",
    "PlanningRect": "Зонная уборка", "PlanningLocation": "Движение к точке",
    "Relocation": "Определение позиции", "DirectionControl": "Ручное управление",
    "BackCharging": "Возврат на базу", "Charging": "Зарядка", "PileCharging": "Зарядка на базе",
    "DirCharging": "Зарядка", "ChargeDone": "Заряд завершён", "Idle": "Ожидание",
    "Standby": "Пауза", "Hibernating": "Сон", "Malfunction": "Ошибка",
}

CLEAN_STATES = {
    "AutoClean", "EdgeClean", "EdgeDetect", "SpotClean", "RoomClean", "SelectClean",
    "MopClean", "SmartClean", "ZmodeClean", "PlanningRect", "PlanningLocation",
    "Relocation", "DirectionControl", "BackCharging",
}
CHARGE_STATES = {"Charging", "PileCharging", "DirCharging", "ChargeDone"}

COMMAND_STATE = {
    "start": "AutoClean", "pause": "Standby", "stop": "Standby",
    "dock": "BackCharging", "spot": "SpotClean", "edge": "EdgeClean",
    "find": "LocationAlarm",
}

config = {}
session = {}
ws = None
robot_status = {}
map_data = None
map_id_sent = None
thing = None
sub_type = None
pending_lock = threading.Lock()
last_status_emit = 0
last_status_snapshot = None


def emit(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def http_post(url, payload, headers=None, timeout=12):
    data = json.dumps(payload).encode("utf-8")
    hdrs = {"Content-Type": "application/json"}
    hdrs.update(headers or {})
    req = urllib.request.Request(url, data=data, headers=hdrs, method="POST")
    context = ssl.create_default_context()
    with urllib.request.urlopen(req, timeout=timeout, context=context) as resp:
        return json.loads(resp.read().decode("utf-8"))


def login():
    region = str(config["region"])
    auth_url = AUTH_URL_CN if region == "86" else AUTH_URL
    # Новый формат API (2026): тело отправляется без обёртки {"json": ...}
    result = http_post(auth_url, {
        "payload": {
            "opt": "login",
            "pwd": hashlib.md5(config["password"].encode()).hexdigest(),
        },
        "header": {
            "language": config.get("language", "en"),
            "app_name": config.get("application", "WeBack"),
            "calling_code": "00" + region,
            "api_version": config.get("api_version", "1.0"),
            "account": config["username"],
            "client_id": config.get("client_id", "yugong_app"),
        },
    })
    if result.get("msg") != "success":
        raise RuntimeError("Ошибка входа WeBack: " + str(result.get("msg")))
    data = result["data"]
    return {
        "jwt": data["jwt_token"],
        "region_name": data["region_name"],
        "wss_url": data["wss_url"],
        "api_url": data["api_url"],
        "expires": time.time() + max(60, int(data.get("expired_time", 3600)) - 120),
    }


def api_call(payload):
    # Заголовки — строчные: заглавные Token/Region облако отклоняет.
    return http_post(session["api_url"], payload, {
        "token": session["jwt"],
        "region": session["region_name"],
    })


def open_socket():
    global ws
    if session["expires"] < time.time():
        session.update(login())
    ws = websocket.create_connection(
        session["wss_url"],
        header={
            "Authorization": BASIC_AUTH,
            "region": session["region_name"],
            "token": session["jwt"],
            "Connection": "keep-alive, Upgrade",
            "handshakeTimeout": "10000",
        },
        timeout=5,
    )
    threading.Thread(target=receiver, daemon=True).start()


def publish(payload):
    for _ in range(3):
        try:
            if ws is None:
                open_socket()
            ws.send(json.dumps(payload))
            return True
        except Exception:
            globals()["ws"] = None
    return False


def send_command(state_payload):
    publish({
        "topic_name": "$aws/things/" + thing + "/shadow/update",
        "opt": "send_to_device",
        "sub_type": sub_type,
        "topic_payload": {"state": state_payload},
        "thing_name": thing,
    })
    sync_status()


def sync_status():
    publish({
        "topic_name": "grit_tech/notify/server_2_device/" + thing,
        "opt": "sync_thing",
        "sub_type": sub_type,
        "topic_payload": {"notify_info": "sync_thing", "cmd_timestamp_s": int(time.time())},
        "thing_name": thing,
    })


def receiver():
    global robot_status, map_data
    while True:
        try:
            if ws is None:
                time.sleep(1)
                continue
            message = ws.recv()
            if not message:
                continue
            data = json.loads(message)
            kind = data.get("notify_info")
            if kind == "thing_status_update":
                robot_status = data.get("thing_status") or {}
            elif kind == "map_data":
                map_data = data.get("map_data")
        except Exception:
            globals()["ws"] = None
            time.sleep(1)


def fetch_map():
    global map_data, map_id_sent
    map_id = robot_status.get("hismap_id")
    if not map_id or str(map_id) == str(map_id_sent):
        return
    try:
        result = api_call({
            "opt": "reuse_map_get",
            "map_id": str(map_id),
            "sub_type": sub_type,
            "thing_name": thing,
        })
        if result.get("msg") == "success":
            map_data = result["data"].get("map_data")
            map_id_sent = map_id
    except Exception as exc:
        emit({"type": "status", "connected": False,
              "telemetry": {"error": "Не удалось получить карту: " + str(exc)}})


def telemetry():
    state = robot_status.get("working_status") or "Idle"
    error = robot_status.get("error_info")
    if error in (None, "NoError", ""):
        error = None
    area = robot_status.get("clean_area")
    try:
        area = round(float(area), 1) if area is not None else None
    except (TypeError, ValueError):
        area = None
    result = {
        "battery": robot_status.get("battery_level"),
        "state": state,
        "stateText": STATE_TEXT.get(state, state),
        "mode": robot_status.get("fan_status"),
        "area": area,
        "cleanTime": robot_status.get("clean_time"),
        "batteryCharging": state in CHARGE_STATES,
        "error": error,
    }
    try:
        result["battery"] = int(result["battery"])
    except (TypeError, ValueError):
        result["battery"] = None
    return result


def emit_status(force=False):
    global last_status_emit, last_status_snapshot
    now = time.time()
    snapshot = json.dumps(robot_status, sort_keys=True, default=str)
    if not force and now - last_status_emit < 3 and snapshot == last_status_snapshot:
        return
    last_status_emit = now
    last_status_snapshot = snapshot
    t = telemetry()
    if map_data and map_data != getattr(emit_status, "last_map", None):
        t["mapData"] = map_data
        emit_status.last_map = map_data
    emit({
        "type": "status",
        "connected": ws is not None,
        "device": {"name": config.get("device") or thing, "model": "Mamibot / WeBack", "id": thing},
        "telemetry": t,
    })


def handle_command(msg):
    action = msg.get("action")
    if action in COMMAND_STATE:
        send_command({"working_status": COMMAND_STATE[action]})
    elif action == "raw":
        send_command(msg.get("params") or {})
    else:
        raise ValueError("Неизвестная команда: " + str(action))
    time.sleep(0.4)
    emit_status(force=True)


def stdin_loop():
    while True:
        line = sys.stdin.readline()
        if not line:
            break
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        if msg.get("type") != "command":
            continue
        try:
            handle_command(msg)
            emit({"type": "result", "id": msg.get("id"), "ok": True})
        except Exception as exc:
            emit({"type": "result", "id": msg.get("id"), "ok": False, "error": str(exc)})


def main():
    global thing, sub_type, config, ws
    try:
        config = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except FileNotFoundError:
        emit({"type": "fatal", "error":
              "Создайте bridge/config.json с полями username, password, region (см. README.md)"})
        return
    except json.JSONDecodeError as exc:
        emit({"type": "fatal", "error": "Ошибка config.json: " + str(exc)})
        return

    for key in ("username", "password", "region"):
        if not config.get(key):
            emit({"type": "fatal", "error": "В config.json не заполнено поле: " + key})
            return

    try:
        session.update(login())
        result = api_call({"opt": "user_thing_list_get"})
        if result.get("msg") != "success":
            raise RuntimeError("Не удалось получить список роботов: " + str(result.get("msg")))
        devices = result["data"]["thing_list"]
        wanted = str(config.get("device", "")).lower()
        selected = None
        for dev in devices:
            name = str(dev.get("thing_nickname", ""))
            if wanted and wanted not in name.lower() and wanted not in str(dev.get("thing_name", "")).lower():
                continue
            selected = dev
            break
        if selected is None and devices:
            selected = devices[0]
        if selected is None:
            raise RuntimeError(
                "Вход выполнен, но список роботов пуст. Проверьте, что пылесос привязан "
                "именно к этому аккаунту WeBack и что вы используете то же приложение "
                "(WeBack, а не Mamibot/Tuya)."
            )

        thing = selected["thing_name"]
        sub_type = selected["sub_type"]
        robot_status.update(selected.get("thing_status") or {})
        open_socket()
        sync_status()
        threading.Thread(target=stdin_loop, daemon=True).start()
        emit_status(force=True)
        emit({"type": "status", "connected": True,
              "device": {"name": selected.get("thing_nickname") or thing,
                         "model": "Mamibot / WeBack", "id": thing}, "telemetry": {}})

        while True:
            fetch_map()
            emit_status()
            time.sleep(1)
    except Exception as exc:
        emit({"type": "fatal", "error": str(exc)})


if __name__ == "__main__":
    main()
