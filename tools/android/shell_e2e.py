#!/usr/bin/env python3
"""Real-phone landscape E2E of the 宝可梦文明 Android shell App (apps/android, docs/tech/android-client.md).

Drives a phone over adb (USB, wireless debugging or a Dora cloud phone) with *real* input
(`adb shell input tap / swipe / keyevent`) and reads the game through the App's WebView
DevTools socket (debug build: localabstract:webview_devtools_remote_<pid>):

 1. (--download-page) the phone's Chrome opens the preview's /app download page (screenshot).
 2. Downloads the APK from the preview (/app/PokemonCiv.apk, MIME checked), `adb install -r`,
    clears the App's data (new player), forces the *system* rotation to portrait.
 3. Launches it. A phone that cannot reach the built-in LAN address gets the App's
    「连不上游戏服务器」 page (the offline / no-network path, screenshot); the run then taps
    「设置地址」 and types --url. With --tether-port the App's traffic is carried over adb instead
    (DevTools port forwarding on the App's WebView), for cloud phones with a lossy VPN path.
 4. Native checks: landscape although the system rotation is portrait, system bars hidden,
    KEEP_SCREEN_ON, shell user agent, html.layout-phone + client-shell.
 5. Core flow, all by finger: drag the map, pinch (two touch points through DevTools), select the
    settler from the turn reminders (the drawer slides in), tap a highlighted tile to move it,
    long-press 下一回合 to end the turn, repeat until the settler stands ≥ 4 tiles from every
    city, tap 建城, open the new city's panel.
 6. Every panel that used to live outside the game: 菜单 hub → 训练家手册 (guide iframe) /
    设置 / 地图图例 / 联机对战, plus 研究 — each closed with the system back key.
 7. Back key with nothing open shows 「退出游戏？」; back again dismisses it; the page never
    navigates (history.length and round unchanged).
 8. (--swipe) edge back swipe with gesture navigation (restored afterwards): inside the guarded
    middle band nothing happens; outside it the swipe behaves like the back key.
 9. 「退出」 really closes the App; relaunching offers 「继续上局」 (autosave) and restores the round.

Evidence (numbered screenshots, screenrecord.mp4, the App's logcat, summary.json) goes to
reports/evidence/android-civ-<time>/.

  BYTEDCLI_CLOUD_SITE=cn rax dora request --os android --manufacturer google --minutes 120 --no-provision --json
  python3 tools/android/shell_e2e.py --serial <adb-serial> --tether-port 8861 \\
      --download-page http://<VPN-IP>:8860/app --swipe
  python3 tools/android/shell_e2e.py --serial <adb-serial> --url https://<VPN-IP>:8861/?client=android

Only the standard library is used.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import queue
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PKG = "com.luobata.pokeciv"
ACTIVITY = f"{PKG}/.MainActivity"
TAG = "PokemonCivShell"
ADB_HOST, ADB_PORT = "127.0.0.1", int(os.environ.get("ANDROID_ADB_SERVER_PORT", "5037"))
SHELL = "window.PokemonCivShell"


class E2EFailure(AssertionError):
    pass


# ---------------------------------------------------------------- adb (from PokeTactics tools/acceptance/android_e2e.py)
class Adb:
    VIEW_LINE = re.compile(r"^(\s*)(\S+)\{[0-9a-f]+ (\S{9}) \S+ (-?\d+),(-?\d+)-(-?\d+),(-?\d+)(.*)\}\s*$")

    def __init__(self, serial: str | None):
        self.bin = shutil.which("adb") or "adb"
        if not serial:
            out = subprocess.run([self.bin, "devices"], capture_output=True, text=True, check=True).stdout
            serials = [line.split()[0] for line in out.splitlines()[1:] if line.strip().endswith("device")]
            if len(serials) != 1:
                raise E2EFailure(f"need exactly one adb device (found {serials}); pass --serial")
            serial = serials[0]
        self.serial = serial

    def run(self, *args: str, timeout: float = 60, check: bool = True) -> str:
        result = subprocess.run([self.bin, "-s", self.serial, *args], capture_output=True, timeout=timeout)
        if check and result.returncode != 0:
            raise E2EFailure(f"adb {' '.join(args)} failed: {result.stderr.decode(errors='replace').strip()}")
        return result.stdout.decode(errors="replace")

    def shell(self, command: str, timeout: float = 60, check: bool = True) -> str:
        return self.run("shell", command, timeout=timeout, check=check)

    def screencap(self, path: Path) -> None:
        data = subprocess.run([self.bin, "-s", self.serial, "exec-out", "screencap", "-p"],
                              capture_output=True, timeout=30, check=True).stdout
        if not data.startswith(b"\x89PNG"):
            raise E2EFailure("screencap did not return a PNG")
        path.write_bytes(data)

    def open_stream(self, service: str, timeout: float = 15) -> socket.socket:
        sock = socket.create_connection((ADB_HOST, ADB_PORT), timeout=timeout)
        for request in (f"host:transport:{self.serial}", service):
            payload = request.encode()
            sock.sendall(b"%04x" % len(payload) + payload)
            status = _recv_exact(sock, 4)
            if status != b"OKAY":
                length = int(_recv_exact(sock, 4), 16) if status == b"FAIL" else 0
                detail = _recv_exact(sock, length).decode(errors="replace") if length else status.decode(errors="replace")
                sock.close()
                raise E2EFailure(f"adb stream {request}: {detail}")
        sock.settimeout(None)
        return sock

    def views(self, activity: str) -> list[dict]:
        """Visible views with absolute boxes from `dumpsys activity top` (works without uiautomator)."""
        dump = self.shell("dumpsys activity top", timeout=40, check=False)
        sections = [part for part in re.split(r"\n\s*ACTIVITY ", dump)[1:] if activity in part.split(None, 1)[0]]
        out: list[dict] = []
        for section in sections:
            stack: list[tuple[int, int, int, bool]] = []
            for line in section.splitlines():
                m = self.VIEW_LINE.match(line)
                if not m:
                    continue
                indent, cls, flags = len(m.group(1)), m.group(2), m.group(3)
                l, t, r, b = map(int, m.group(4, 5, 6, 7))
                while stack and stack[-1][0] >= indent:
                    stack.pop()
                px, py, pvis = (stack[-1][1], stack[-1][2], stack[-1][3]) if stack else (0, 0, True)
                visible = pvis and flags[0] == "V"
                ax, ay = px + l, py + t
                stack.append((indent, ax, ay, visible))
                if visible and r > l and b > t:
                    out.append({"indent": indent, "cls": cls, "box": (ax, ay, ax + r - l, ay + b - t), "tail": m.group(8),
                                "center": (ax + (r - l) // 2, ay + (b - t) // 2)})
        return out

    def find_view(self, view_id: str, activity: str) -> dict | None:
        return next((node for node in self.views(activity) if view_id in node["tail"]), None)


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    data = b""
    while len(data) < n:
        chunk = sock.recv(n - len(data))
        if not chunk:
            raise ConnectionError("stream closed")
        data += chunk
    return data


class WebSocket:
    """Minimal RFC 6455 client over an already-open stream (text frames only)."""

    def __init__(self, sock: socket.socket, path: str):
        self.sock = sock
        key = base64.b64encode(os.urandom(16)).decode()
        sock.sendall((f"GET {path} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                      f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = sock.recv(1)
            if not chunk:
                raise E2EFailure("DevTools socket closed during the handshake")
            head += chunk
        if b" 101 " not in head.split(b"\r\n", 1)[0]:
            raise E2EFailure("DevTools refused the websocket: " + head.split(b"\r\n", 1)[0].decode())
        self.lock = threading.Lock()

    def send(self, text: str) -> None:
        payload, mask = text.encode(), os.urandom(4)
        n = len(payload)
        header = bytes([0x81]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack(">H", n) if n < 1 << 16
                                  else bytes([0x80 | 127]) + struct.pack(">Q", n))
        with self.lock:
            self.sock.sendall(header + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))

    def recv(self) -> str | None:
        message = b""
        while True:
            b0, b1 = _recv_exact(self.sock, 2)
            opcode, n = b0 & 0x0F, b1 & 0x7F
            if n == 126:
                n = struct.unpack(">H", _recv_exact(self.sock, 2))[0]
            elif n == 127:
                n = struct.unpack(">Q", _recv_exact(self.sock, 8))[0]
            mask = _recv_exact(self.sock, 4) if b1 & 0x80 else None
            data = _recv_exact(self.sock, n) if n else b""
            if mask:
                data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
            if opcode == 0x8:
                return None
            if opcode == 0x9:
                with self.lock:
                    self.sock.sendall(bytes([0x8A, 0x80 | len(data)]) + b"\0\0\0\0" + data)
                continue
            if opcode in (0x0, 0x1, 0x2):
                message += data
                if b0 & 0x80:
                    return message.decode(errors="replace")


class Cdp:
    """DevTools connection to the App's WebView (browser endpoint, flat sessions)."""

    def __init__(self, adb: Adb, socket_name: str):
        self.ws = WebSocket(adb.open_stream(f"localabstract:{socket_name}"), "/devtools/browser")
        self.next_id = 0
        self.pending: dict[int, queue.Queue] = {}
        self.listeners: list = []
        self.lock = threading.Lock()
        threading.Thread(target=self._reader, daemon=True).start()

    def _reader(self) -> None:
        while True:
            try:
                text = self.ws.recv()
            except (OSError, ConnectionError):
                text = None
            if text is None:
                for box in list(self.pending.values()):
                    box.put({"error": {"message": "DevTools connection closed"}})
                return
            message = json.loads(text)
            if "id" in message:
                box = self.pending.pop(message["id"], None)
                if box:
                    box.put(message)
            else:
                for listener in list(self.listeners):
                    try:
                        listener(message)
                    except Exception as exc:  # a listener bug must not kill the reader
                        print("listener error:", exc, file=sys.stderr)

    def call(self, method: str, params: dict | None = None, session: str | None = None, timeout: float = 30):
        with self.lock:
            self.next_id += 1
            mid = self.next_id
        box: queue.Queue = queue.Queue()
        self.pending[mid] = box
        message = {"id": mid, "method": method, "params": params or {}}
        if session:
            message["sessionId"] = session
        self.ws.send(json.dumps(message))
        try:
            reply = box.get(timeout=timeout)
        except queue.Empty:
            self.pending.pop(mid, None)
            raise E2EFailure(f"DevTools {method} timed out")
        if "error" in reply:
            raise E2EFailure(f"DevTools {method}: {reply['error'].get('message')}")
        return reply.get("result", {})


class Tether:
    """DevTools port forwarding on the WebView: phone localhost:<port> -> adb -> this machine."""

    def __init__(self, adb: Adb, cdp: Cdp, port: int, target: tuple[str, int]):
        self.adb, self.cdp, self.port, self.target = adb, cdp, port, target
        self.connections = 0
        cdp.listeners.append(self._on_event)
        cdp.call("Tethering.bind", {"port": port})

    def _on_event(self, message: dict) -> None:
        if message.get("method") == "Tethering.accepted" and message["params"].get("port") == self.port:
            threading.Thread(target=self._bridge, args=(message["params"]["connectionId"],), daemon=True).start()

    def _bridge(self, connection_id: str) -> None:
        try:
            phone = self.adb.open_stream(f"localabstract:{connection_id}")
            server = socket.create_connection(self.target, timeout=10)
            server.settimeout(None)
        except (OSError, E2EFailure) as exc:
            print("tether connection failed:", exc, file=sys.stderr)
            return
        self.connections += 1

        def pump(src: socket.socket, dst: socket.socket) -> None:
            try:
                while chunk := src.recv(65536):
                    dst.sendall(chunk)
            except OSError:
                pass
            finally:
                for s in (src, dst):
                    try:
                        s.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass

        threading.Thread(target=pump, args=(phone, server), daemon=True).start()
        pump(server, phone)
        phone.close()
        server.close()


class Page:
    def __init__(self, cdp: Cdp, target_id: str):
        self.cdp = cdp
        self.session = cdp.call("Target.attachToTarget", {"targetId": target_id, "flatten": True})["sessionId"]
        self.errors: list[str] = []
        self.requests: dict[str, str] = {}
        cdp.listeners.append(self._on_event)
        for domain in ("Runtime", "Network", "Page"):
            self.send(f"{domain}.enable")

    def send(self, method: str, params: dict | None = None, timeout: float = 30):
        return self.cdp.call(method, params, session=self.session, timeout=timeout)

    def _on_event(self, message: dict) -> None:
        if message.get("sessionId") != self.session:
            return
        method, params = message.get("method"), message.get("params", {})
        if method == "Runtime.exceptionThrown":
            detail = params.get("exceptionDetails", {})
            self.errors.append("exception: " + (detail.get("exception", {}).get("description") or detail.get("text", "")))
        elif method == "Runtime.consoleAPICalled" and params.get("type") == "error":
            self.errors.append("console.error: " + " ".join(str(a.get("value", a.get("description", ""))) for a in params.get("args", [])))
        elif method == "Network.requestWillBeSent":
            self.requests[params["requestId"]] = params["request"]["url"]
        elif method == "Network.responseReceived":
            status = params["response"]["status"]
            if status >= 400 and not params["response"]["url"].endswith("/favicon.ico"):
                self.errors.append(f"HTTP {status}: {params['response']['url']}")
        elif method == "Network.loadingFailed" and not params.get("canceled") and params.get("errorText") != "net::ERR_ABORTED":
            self.errors.append(f"request failed ({params.get('errorText')}): {self.requests.get(params['requestId'], '?')}")

    def eval(self, expression: str, timeout: float = 30):
        result = self.send("Runtime.evaluate", {"expression": expression, "returnByValue": True, "awaitPromise": True}, timeout=timeout)
        if "exceptionDetails" in result:
            raise E2EFailure(f"evaluate failed: {result['exceptionDetails'].get('text')} in {expression[:100]}")
        return result.get("result", {}).get("value")

    def wait(self, expression: str, timeout: float = 30, what: str | None = None):
        deadline, last = time.monotonic() + timeout, None
        while time.monotonic() < deadline:
            try:
                last = self.eval(expression)
            except E2EFailure:
                last = None
            if last:
                return last
            time.sleep(0.3)
        raise E2EFailure(f"timed out waiting for {what or expression}")


# ---------------------------------------------------------------- the run
class CivShellRun:
    def __init__(self, args):
        self.args = args
        self.adb = Adb(args.serial)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        self.out = Path(args.out or ROOT / "reports" / "evidence" / f"android-civ-{stamp}")
        self.out.mkdir(parents=True, exist_ok=True)
        self.started = time.monotonic()
        self.shots = 0
        self.steps: list[dict] = []
        self.summary: dict = {"ok": False, "serial": self.adb.serial, "app": PKG, "steps": self.steps, "checks": {}}
        self.checks = self.summary["checks"]
        self.seen_lines: set[str] = set()
        self.all_lines: list[str] = []
        self.recorder = None
        self.rotation_restore = None
        self.nav_restore = None
        self.tether = None
        self.page: Page | None = None
        self.webview_box = (0, 0, 0, 0)
        self.dpr = 1.0

    # ------------------------------------------------------------ helpers
    def log(self, name: str, **detail) -> None:
        row = {"step": name, "t": round(time.monotonic() - self.started, 1), **detail}
        self.steps.append(row)
        print(f"[{row['t']:6.1f}s] {name}" + (f"  {json.dumps(detail, ensure_ascii=False)}" if detail else ""), flush=True)

    def check(self, name: str, ok: bool, **detail) -> None:
        self.checks[name] = {"ok": bool(ok), **detail}
        self.log(("ok  " if ok else "BAD ") + name, **detail)
        if not ok:
            raise E2EFailure(f"check failed: {name} {json.dumps(detail, ensure_ascii=False)}")

    def shot(self, name: str) -> str:
        self.shots += 1
        path = self.out / f"{self.shots:02d}-{name}.png"
        self.adb.screencap(path)
        return path.name

    def new_log(self) -> list[str]:
        out = self.adb.shell(f"logcat -d -v time -s {TAG}:*", check=False)
        fresh = [line for line in out.splitlines() if TAG in line and line not in self.seen_lines]
        self.seen_lines.update(fresh)
        self.all_lines += fresh
        return fresh

    def wait_log(self, pattern: str, timeout: float = 20) -> str:
        rx, seen = re.compile(pattern), []
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            seen += self.new_log()
            for line in seen:
                if rx.search(line):
                    return line
            time.sleep(0.4)
        raise E2EFailure(f"no App log line matching {pattern!r} (saw {seen[-5:]})")

    def focus(self) -> str:
        out = self.adb.shell("dumpsys window | grep -E 'mCurrentFocus='", check=False)
        lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
        return next((ln for ln in lines if not ln.endswith("=null")), lines[0] if lines else "")

    def in_app(self) -> bool:
        return f"{PKG}/" in self.focus()

    def state(self) -> dict:
        return self.page.eval(f"{SHELL}.state()")

    def tap_view(self, view_id: str, timeout: float = 15) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            node = self.adb.find_view(f"id/{view_id}", PKG + "/")
            if node:
                self.adb.shell(f"input tap {node['center'][0]} {node['center'][1]}")
                return
            time.sleep(0.5)
        raise E2EFailure(f"view {view_id} not found")

    def to_device(self, x: float, y: float) -> tuple[int, int]:
        left, top = self.webview_box[0], self.webview_box[1]
        return int(left + x * self.dpr), int(top + y * self.dpr)

    def element_point(self, selector: str, timeout: float = 15) -> tuple[float, float]:
        """CSS-px centre of a visible element that a tap there would actually hit."""
        probe = ("(() => { const el = [...document.querySelectorAll(%s)].find(e => !e.disabled && e.getClientRects().length"
                 " && getComputedStyle(e).visibility !== 'hidden'); if (!el) return null;"
                 " const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;"
                 " const top = document.elementFromPoint(x, y);"
                 " return top && (top === el || el.contains(top) || top.contains(el)) ? {x, y} : null; })()") % json.dumps(selector)
        point = self.page.wait(probe, timeout, what=f"tappable {selector}")
        return point["x"], point["y"]

    def tap(self, selector: str, timeout: float = 15) -> None:
        """A real finger tap (adb input) on the element's centre."""
        x, y = self.to_device(*self.element_point(selector, timeout))
        self.adb.shell(f"input tap {x} {y}")
        time.sleep(0.5)

    def long_press(self, selector: str, ms: int = 900) -> None:
        x, y = self.to_device(*self.element_point(selector))
        self.adb.shell(f"input swipe {x} {y} {x} {y} {ms}")
        time.sleep(0.6)

    def wait_dialog_shown(self) -> None:
        """「退出游戏？」 logged (possibly in the same batch as the back line already read)."""
        if not any("exit dialog shown" in line for line in self.all_lines[-6:]):
            self.wait_log(r"exit dialog shown", 5)

    def back_key(self) -> str:
        self.new_log()
        self.adb.shell("input keyevent KEYCODE_BACK")
        return self.wait_log(r"back -> |exit dialog dismissed|exit dialog cancelled", 8)

    def dialog_button(self, label: str) -> None:
        """AlertDialog buttons by keyboard focus (cloud phones have no uiautomator): [退出][继续游戏]."""
        for _ in range({"退出": 1, "继续游戏": 2}[label]):
            self.adb.shell("input keyevent KEYCODE_TAB")
            time.sleep(0.3)
        self.adb.shell("input keyevent KEYCODE_ENTER")
        time.sleep(1)

    # ------------------------------------------------------------ phases
    def prepare_device(self) -> None:
        self.stay_on = self.adb.shell("settings get global stay_on_while_plugged_in", check=False).strip()
        self.adb.shell("input keyevent KEYCODE_WAKEUP", check=False)
        self.adb.shell("wm dismiss-keyguard", check=False)
        self.adb.shell("svc power stayon true", check=False)
        if self.args.record:
            self.adb.shell("rm -f /sdcard/civ-e2e.mp4", check=False)
            self.recorder = subprocess.Popen([self.adb.bin, "-s", self.adb.serial, "shell", "screenrecord", "--bit-rate", "4000000",
                                              "--time-limit", "180", "/sdcard/civ-e2e.mp4"],
                                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def stop_recording(self) -> str | None:
        if not self.recorder:
            return None
        self.adb.shell("pkill -INT screenrecord", check=False)
        try:
            self.recorder.wait(timeout=15)
        except subprocess.TimeoutExpired:
            self.recorder.kill()
        time.sleep(2)
        target = self.out / "screenrecord.mp4"
        self.adb.run("pull", "/sdcard/civ-e2e.mp4", str(target), check=False, timeout=120)
        self.adb.shell("rm -f /sdcard/civ-e2e.mp4", check=False)
        return target.name if target.exists() and target.stat().st_size > 0 else None

    def device_info(self) -> dict:
        prop = lambda key: self.adb.shell(f"getprop {key}").strip()
        webview = re.search(r"versionName=(\S+)", self.adb.shell("dumpsys package com.google.android.webview", check=False))
        return {"model": prop("ro.product.model"), "android": prop("ro.build.version.release"), "sdk": prop("ro.build.version.sdk"),
                "webview": webview.group(1) if webview else None, "screen": self.adb.shell("wm size").strip().split(":")[-1].strip()}

    def download_page(self) -> None:
        url = self.args.download_page
        self.adb.shell(f"am start -a android.intent.action.VIEW -d '{url}' -n com.android.chrome/com.google.android.apps.chrome.Main",
                       check=False)
        time.sleep(8)
        self.log("download page in the phone's Chrome", url=url, shot=self.shot("download-page"))
        self.adb.shell("am force-stop com.android.chrome", check=False)
        self.adb.shell("input keyevent KEYCODE_HOME", check=False)

    def gesture_navigation(self) -> None:
        """Switch to gesture navigation before the App starts: the overlay change recreates running activities."""
        mode = self.adb.shell("settings get secure navigation_mode", check=False).strip()
        self.summary["navigation_mode_before"] = mode
        if mode != "2":
            self.nav_restore = "threebutton" if mode == "0" else "twobutton"
            self.adb.shell("cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.gestural", check=False)
            time.sleep(3)

    def install_app(self) -> None:
        url = self.args.apk_url
        tmp = Path(tempfile.mkdtemp(prefix="civ-shell-")) / "PokemonCiv.apk"
        with urllib.request.urlopen(url, timeout=60) as response:
            ctype = response.headers.get("Content-Type")
            tmp.write_bytes(response.read())
        self.check("APK downloadable from the preview", ctype == "application/vnd.android.package-archive"
                   and tmp.stat().st_size > 100_000, url=url, bytes=tmp.stat().st_size, contentType=ctype)
        self.adb.run("install", "-r", str(tmp), timeout=180)
        info = self.adb.shell(f"dumpsys package {PKG}", check=False)
        version = re.search(r"versionName=(\S+)", info)
        self.summary["app_version"] = version.group(1) if version else None
        self.log("installed", version=self.summary["app_version"])
        self.adb.shell(f"pm clear {PKG}", check=False)
        # Force the system rotation to portrait: the App must still come up in landscape.
        auto = self.adb.shell("settings get system accelerometer_rotation", check=False).strip()
        user = self.adb.shell("settings get system user_rotation", check=False).strip()
        self.rotation_restore = (auto, user)
        self.adb.shell("settings put system accelerometer_rotation 0", check=False)
        self.adb.shell("settings put system user_rotation 0", check=False)
        # Cloud phones pin the display to the user rotation and letterbox fixed-orientation apps; a real phone
        # rotates for them. Unpin for the run (restored at the end) so the App's landscape lock can rotate the display.
        fixed = self.adb.shell("wm fixed-to-user-rotation", check=False).strip().lower()
        self.fixed_restore = "enabled" if "enabled" in fixed else None
        self.adb.shell("wm fixed-to-user-rotation disabled", check=False)

    def start_tether(self) -> None:
        pid = self.adb.shell(f"pidof {PKG}", check=False).strip().split()[0]
        if self.tether is not None and getattr(self, "tether_pid", None) == pid:
            self.log("tether still bound (same App process after 退出)")  # finish() keeps the process and its WebView
            return
        self.tether_pid = pid
        cdp = Cdp(self.adb, f"webview_devtools_remote_{pid}")
        self.tether = Tether(self.adb, cdp, self.args.phone_port, ("127.0.0.1", self.args.tether_port))
        self.summary["tether"] = {"phone": f"localhost:{self.args.phone_port}", "server": f"127.0.0.1:{self.args.tether_port}"}
        self.log("tether bound", **self.summary["tether"])

    def launch(self) -> None:
        self.adb.shell("logcat -c", check=False)
        self.adb.shell(f"am start -W -n {ACTIVITY}", timeout=60)
        line = self.wait_log(r"page ready http|error page", 45)
        self.summary["first_load"] = line.split(": ", 1)[-1]
        if "error page" in line:
            time.sleep(1)
            self.log("error page (default LAN address unreachable from this phone)", shot=self.shot("offline-error-page"))
            if self.args.tether_port:
                self.start_tether()
            self.tap_view("error_settings")
            time.sleep(1.5)
            self.check("settings page opened from the error page", "SettingsActivity" in self.focus(), focus=self.focus())
            self.adb.shell("input keycombination KEYCODE_CTRL_LEFT KEYCODE_A", check=False)
            self.adb.shell(f"input text '{self.args.url}'")
            time.sleep(0.6)
            self.log("settings", url=self.args.url, shot=self.shot("shell-settings"))
            self.tap_view("settings_save")
            self.wait_log(r"load " + re.escape(self.args.url), 15)
            self.wait_log(r"page ready http", 60)

    def attach(self) -> Page:
        pid = self.adb.shell(f"pidof {PKG}", check=False).strip().split()[0]
        name = f"webview_devtools_remote_{pid}"
        if name not in self.adb.shell("cat /proc/net/unix", check=False):
            raise E2EFailure(f"no WebView DevTools socket {name} (debug build?)")
        cdp = Cdp(self.adb, name)
        target = None
        for _ in range(40):
            pages = [t for t in cdp.call("Target.getTargets")["targetInfos"] if t["type"] == "page"]
            target = next((t["targetId"] for t in pages if t["url"].startswith(("http://", "https://"))), None)
            if target:
                break
            time.sleep(0.5)
        if not target:
            raise E2EFailure("the WebView has no game page")
        page = Page(cdp, target)
        page.wait(f"{SHELL} && {SHELL}.probe && document.querySelector('#end-turn')?.textContent.trim().length > 0", 60, "game page")
        self.page = page
        node = self.adb.find_view("id/shell_webview", PKG + "/")
        self.webview_box = node["box"] if node else (0, 0, 0, 0)
        self.dpr = float(page.eval("devicePixelRatio"))
        return page

    def native_checks(self) -> None:
        info = self.page.eval("({ua: navigator.userAgent, w: innerWidth, h: innerHeight, cls: document.documentElement.className,"
                              f" state: {SHELL}.state(), resume: !!document.querySelector('.resume-bar')}})")
        self.summary["page"] = {k: info[k] for k in ("w", "h", "cls")}
        self.check("shell user agent", "PokemonCivShell/" in info["ua"], ua=info["ua"][-60:])
        self.check("phone layout + shell classes", "layout-phone" in info["cls"] and "client-shell" in info["cls"], cls=info["cls"])
        rotation = re.search(r"mRotation=(\d)", self.adb.shell("dumpsys window | grep -E ' mRotation='", check=False))
        self.check("landscape although the system rotation is locked to portrait", info["w"] > info["h"] and info["h"] >= 300,
                   viewport=f"{info['w']}x{info['h']}", display_rotation=rotation.group(1) if rotation else None,
                   user_rotation=self.adb.shell("settings get system user_rotation", check=False).strip())
        dump = self.adb.shell("dumpsys window", timeout=40, check=False)
        bars = {k: (m.group(1) if (m := re.search(rf"InsetsSource id=\S+ type={k} .*?visible=(true|false)", dump)) else None)
                for k in ("statusBars", "navigationBars")}
        self.check("immersive: system bars hidden", bars["statusBars"] == "false" and bars["navigationBars"] == "false", **bars)
        windows = self.adb.shell("dumpsys window windows", timeout=40, check=False)
        block = next((part for part in windows.split("Window #") if f"{PKG}/{PKG}.MainActivity" in part), "")
        self.check("screen kept on (FLAG_KEEP_SCREEN_ON)", "KEEP_SCREEN_ON" in block)
        self.check("first start is a new game (no resume offer)", not info["resume"])
        self.log("game start", state=info["state"], shot=self.shot("game-start-landscape"))

    def map_gestures(self) -> None:
        before = self.state()["camera"]
        w, h = self.page.eval("[innerWidth, innerHeight]")
        x0, y0 = self.to_device(w * 0.35, h * 0.55)
        x1, y1 = self.to_device(w * 0.55, h * 0.45)
        self.adb.shell(f"input swipe {x0} {y0} {x1} {y1} 400")
        time.sleep(0.6)
        dragged = self.state()["camera"]
        self.check("finger drag pans the map", abs(dragged["x"] - before["x"]) > 20, before=before, after=dragged)
        # Two-finger pinch: adb input has one pointer only, so two touch points go through DevTools' input pipeline.
        cx, cy = w * 0.4, h * 0.55
        touch = lambda kind, pts: self.page.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": [
            {"x": x, "y": y, "id": i, "radiusX": 4, "radiusY": 4, "force": 1} for i, (x, y) in enumerate(pts)]})
        touch("touchStart", [(cx - 40, cy), (cx + 40, cy)])
        for step in range(1, 7):
            touch("touchMove", [(cx - 40 - step * 18, cy), (cx + 40 + step * 18, cy)])
            time.sleep(0.03)
        touch("touchEnd", [])
        time.sleep(0.4)
        pinched = self.state()["camera"]
        self.check("two-finger pinch zooms the map", pinched["zoom"] > dragged["zoom"] * 1.3, before=dragged["zoom"], after=pinched["zoom"])
        self.tap(".phone-map-tools [data-phone-map='fit']")
        self.log("map gestures", shot=self.shot("map-pinched-then-centred"))

    def settler(self) -> dict | None:
        units = self.page.eval(f"{SHELL}.probe.units()")
        return next((u for u in units if u["defId"] == "settler"), None)

    def visible_target(self, unit_id: int) -> tuple[int, float, float] | None:
        """Reachable tile farthest from every city whose centre is on open map (not under panels)."""
        js = f"""(() => {{
          const p = {SHELL}.probe, own = new Set(p.units().map(u => u.index)), cities = new Set(p.cities().map(c => c.index));
          const blockers = ['#context-drawer', '#drawer-tab', '.turn-block', '#unit-action-bar', '.phone-map-tools', '.hud-notices',
            '#opening-goals', '#toast-host', '.topbar'].flatMap(s => [...document.querySelectorAll(s)])
            .filter(e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden').map(e => e.getBoundingClientRect());
          const free = (x, y) => x > 30 && y > 60 && x < innerWidth - 30 && y < innerHeight - 20
            && !blockers.some(r => x > r.left - 16 && x < r.right + 16 && y > r.top - 16 && y < r.bottom + 16);
          return p.reachable({unit_id}).filter(i => !own.has(i) && !cities.has(i))
            .map(i => ({{ i, d: p.cityDistance(i), pt: p.tilePoint(i) }}))
            .filter(c => free(c.pt.x, c.pt.y)).sort((a, b) => b.d - a.d)[0] ?? null;
        }})()"""
        best = self.page.eval(js)
        return (best["i"], best["pt"]["x"], best["pt"]["y"]) if best else None

    def select_settler(self, unit_id: int) -> None:
        reminder = f'#turn-reminders [data-reminder="unit:{unit_id}"]'
        if self.page.eval(f"!!document.querySelector({json.dumps(reminder)})"):
            self.tap(reminder)
        else:
            pt = self.page.eval(f"(() => {{ const u = {SHELL}.probe.units().find(u => u.id === {unit_id}); return {SHELL}.probe.tilePoint(u.index); }})()")
            x, y = self.to_device(pt["x"], pt["y"])
            self.adb.shell(f"input tap {x} {y}")
            time.sleep(0.6)
        self.page.wait(f"{SHELL}.state().selection.startsWith('{unit_id}|')", 8, "settler selected")

    def end_turn(self) -> int:
        round_before = self.state()["round"]
        self.long_press("#end-turn")
        self.page.wait(f"{SHELL}.state().round > {round_before}", 60, "next round")
        # AI turns and their presentation: wait until the end-turn button is usable again.
        self.page.wait("!document.querySelector('#end-turn').disabled", 60, "own turn again")
        return self.state()["round"]

    def core_flow(self) -> None:
        settler = self.settler()
        self.check("settler at the start", settler is not None)
        self.select_settler(settler["id"])
        time.sleep(0.6)
        st = self.state()
        self.check("selecting the settler slides the drawer in", st["drawer"], selection=st["selection"])
        self.log("settler selected", shot=self.shot("settler-selected-drawer"))
        moves, founded, ended_turns = 0, False, 0
        for _ in range(8):
            settler = self.settler()
            if settler is None:
                break
            dist = self.page.eval(f"{SHELL}.probe.cityDistance({settler['index']})")
            if dist >= 4 and settler["actionLeft"]:
                self.select_settler(settler["id"])
                cities_before = len(self.page.eval(f"{SHELL}.probe.cities()"))
                self.tap("#unit-action-bar [data-action='found']")
                self.page.wait(f"{SHELL}.probe.cities().length > {cities_before}", 10, "city founded")
                founded = True
                time.sleep(0.8)
                self.log("city founded", distance=dist, shot=self.shot("city-founded"))
                break
            if settler["actionLeft"]:
                self.select_settler(settler["id"])
                target = self.visible_target(settler["id"])
                if target is None and self.state()["drawer"]:
                    self.tap("#drawer-tab")
                    target = self.visible_target(settler["id"])
                if target is not None:
                    index, x, y = target
                    dx, dy = self.to_device(x, y)
                    self.adb.shell(f"input tap {dx} {dy}")
                    self.page.wait(f"{SHELL}.probe.units().some(u => u.id === {settler['id']} && u.index === {index})", 10, "settler moved")
                    moves += 1
                    if moves == 1:
                        self.log("unit moved by tapping a highlighted tile", to=index, shot=self.shot("unit-moved"))
                    continue
            if ended_turns == 0:
                self.log("end turn by long press", shot=self.shot("before-end-turn"))
            round_now = self.end_turn()
            ended_turns += 1
            if ended_turns == 1:
                self.log("turn ended", round=round_now, shot=self.shot("next-round"))
        self.summary["core"] = {"moves": moves, "turns_ended": ended_turns, "round": self.state()["round"]}
        self.check("moved the settler by tapping the map", moves >= 1, moves=moves)
        self.check("ended turns by long-pressing 下一回合", ended_turns >= 1, turns=ended_turns)
        self.check("founded a city with 建城", founded)
        # The founded city is selected with its panel in the drawer.
        self.page.wait(f"{SHELL}.state().drawer && !!document.querySelector('#economy')?.getClientRects().length", 10, "new city's panel")
        self.log("new city's panel in the drawer", selection=self.state()["selection"])
        # Tap the capital on the map: the drawer switches to its city panel (a second tap cycles through the tile's units).
        self.tap("#drawer-tab")
        self.tap(".phone-map-tools [data-phone-map='fit']")
        capital = self.page.eval(f"{SHELL}.probe.cities()[0]")
        for _ in range(3):
            pt = self.page.eval(f"{SHELL}.probe.tilePoint({capital['index']})")
            x, y = self.to_device(pt["x"], pt["y"])
            self.adb.shell(f"input tap {x} {y}")
            time.sleep(0.8)
            if self.state()["selection"].split("|")[1] == str(capital["id"]):
                break
        self.page.wait(f"{SHELL}.state().selection.split('|')[1] === '{capital['id']}' && {SHELL}.state().drawer", 10, "capital's city panel")
        time.sleep(0.6)
        self.check("tapping a city on the map opens its city panel in the drawer", True, selection=self.state()["selection"],
                   shot=self.shot("city-panel"))

    def ported_panels(self) -> None:
        def via_menu(hub: str, screen: str, ready: str, name: str) -> None:
            self.tap("[data-open-screen='menu']")
            self.page.wait("!document.querySelector('#screen-menu').hidden", 5, "menu")
            self.tap(f"[data-client-open='{hub}']")
            self.page.wait(ready, 20, name)
            time.sleep(0.8)
            shot = self.shot(f"panel-{hub}")
            line = self.back_key()
            closed = self.page.wait("document.querySelector('#screen-host').hidden", 5, f"{name} closed by back")
            self.check(f"{name} opens in the game and the back key closes it", "page closed a panel" in line and closed and self.in_app(),
                       shot=shot, back=line.split(": ", 1)[-1])

        via_menu("guide", "guide", "(() => { const f = document.querySelector('#client-guide-frame');"
                 " return f && f.contentDocument && f.contentDocument.querySelectorAll('#guide-nav a').length > 5"
                 " && f.contentDocument.documentElement.classList.contains('guide-embed'); })()", "训练家手册 (guide)")
        via_menu("settings", "settings", "!!document.querySelector('#screen-settings:not([hidden]) #show-yields')", "设置")
        via_menu("legend", "legend", "!!document.querySelector('#screen-legend:not([hidden]) #legend li')", "地图图例")
        via_menu("multiplayer", "multiplayer", "!!document.querySelector('#screen-multiplayer:not([hidden]) #client-mp-open')", "联机对战")
        self.tap("[data-open-screen='research']")
        self.page.wait("!document.querySelector('#screen-research').hidden", 5, "research")
        time.sleep(0.5)
        shot = self.shot("panel-research")
        line = self.back_key()
        self.check("研究 screen closes with back", "page closed a panel" in line, shot=shot)

    def back_tests(self) -> None:
        before = self.page.eval(f"({{href: location.href, history: history.length, round: {SHELL}.state().round}})")
        closes = 0
        for _ in range(6):
            line = self.back_key()
            if "exit dialog" in line:
                break
            closes += 1
        else:
            raise E2EFailure("back never reached the exit dialog")
        self.wait_dialog_shown()
        time.sleep(0.6)
        self.check("nothing left to close: 「退出游戏？」 shown, App still in front", self.in_app(), closed_first=closes,
                   shot=self.shot("back-exit-dialog"))
        self.adb.shell("input keyevent KEYCODE_BACK")
        self.wait_log(r"exit dialog (dismissed|cancelled)", 5)
        time.sleep(0.6)
        after = self.page.eval(f"({{href: location.href, history: history.length, round: {SHELL}.state().round}})")
        self.check("back on the dialog dismisses it; the page never navigated", self.in_app() and after == before, before=before, after=after,
                   shot=self.shot("back-dialog-dismissed"))

    def swipe_tests(self) -> None:
        self.check("gesture navigation on for the swipe tests",
                   self.adb.shell("settings get secure navigation_mode", check=False).strip() == "2")
        width, height = map(int, self.adb.shell("wm size").strip().split(":")[-1].strip().split("x"))
        long_side, short_side = max(width, height), min(width, height)
        mid_y = short_side // 2
        self.new_log()
        self.adb.shell(f"input swipe 2 {mid_y} {long_side // 3} {mid_y} 250")
        time.sleep(1.5)
        fresh = [line for line in self.new_log() if "back -> " in line]
        self.check("edge swipe in the guarded middle band: no back, App in front", not fresh and self.in_app(), log=fresh)
        # Outside the band (near the top) the immersive two-step swipe is a back gesture: the page closes a layer or asks.
        top_y = short_side // 8
        for _ in range(2):
            self.adb.shell(f"input swipe 2 {top_y} {long_side // 3} {top_y} 250")
            time.sleep(0.4)
        line = self.wait_log(r"back -> ", 8)
        self.check("edge swipe outside the band is routed to the game's back handler", self.in_app(), back=line.split(": ", 1)[-1],
                   shot=self.shot("edge-swipe"))
        if "exit dialog" in line:
            self.adb.shell("input keyevent KEYCODE_BACK")
            self.wait_log(r"exit dialog (dismissed|cancelled)", 5)

    def exit_and_resume(self) -> None:
        round_before = self.state()["round"]
        line = ""
        for _ in range(6):
            line = self.back_key()
            if "exit dialog" in line:
                break
        self.wait_dialog_shown()
        self.dialog_button("退出")
        self.wait_log(r"exit confirmed", 5)
        time.sleep(1.5)
        self.check("「退出」 closes the App", not self.in_app(), focus=self.focus(), shot=self.shot("exited"))
        self.adb.shell(f"am start -W -n {ACTIVITY}", timeout=60)
        if self.args.tether_port:
            time.sleep(1.0)
            self.start_tether()
        if "error page" in self.wait_log(r"page ready http|error page", 60):
            self.tap_view("error_retry")
            self.wait_log(r"page ready http", 60)
        page = self.attach()
        page.wait("!!document.querySelector('.resume-bar')", 20, "resume offer")
        time.sleep(0.5)
        shot = self.shot("relaunch-resume-offer")
        self.tap("[data-resume='yes']")
        page.wait(f"{SHELL}.state().round === {round_before}", 20, "resumed round")
        self.check("relaunch offers 继续上局 and restores the autosaved round", True, round=round_before, shot=shot)
        self.log("resumed", shot=self.shot("resumed"))

    def execute(self) -> int:
        try:
            self.summary["device"] = self.device_info()
            self.log("device", **self.summary["device"])
            self.prepare_device()
            if self.args.download_page:
                self.download_page()
            self.install_app()
            if self.args.swipe:
                self.gesture_navigation()
            self.launch()
            self.attach()
            self.native_checks()
            self.map_gestures()
            self.core_flow()
            self.ported_panels()
            self.back_tests()
            if self.args.swipe:
                self.swipe_tests()
            self.exit_and_resume()
            self.new_log()
            self.summary["back_log"] = [l.split(": ", 1)[-1] for l in self.all_lines if "back -> " in l]
            errors = self.page.errors
            self.summary["errors"] = errors
            if errors:
                raise E2EFailure("page errors: " + "; ".join(errors[:10]))
            self.summary["ok"] = True
            return 0
        except (E2EFailure, OSError, subprocess.SubprocessError, KeyError, TypeError) as exc:
            self.summary["failure"] = f"{type(exc).__name__}: {exc}"
            self.log("FAILED", error=str(exc))
            try:
                self.shot("failure")
            except Exception:
                pass
            return 1
        finally:
            self.summary["recording"] = self.stop_recording()
            try:
                self.new_log()
            except Exception:
                pass
            (self.out / "logcat.txt").write_text("\n".join(self.all_lines) + "\n")
            if self.rotation_restore:
                auto, user = self.rotation_restore
                self.adb.shell(f"settings put system user_rotation {user if user != 'null' else 0}", check=False)
                self.adb.shell(f"settings put system accelerometer_rotation {auto if auto != 'null' else 1}", check=False)
            if getattr(self, "fixed_restore", None):
                self.adb.shell(f"wm fixed-to-user-rotation {self.fixed_restore}", check=False)
            if self.nav_restore:
                self.adb.shell(f"cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.{self.nav_restore}", check=False)
            if getattr(self, "stay_on", "") in ("0", "null", ""):
                self.adb.shell("svc power stayon false", check=False)
            self.summary["seconds"] = round(time.monotonic() - self.started, 1)
            self.summary["screenshots"] = sorted(p.name for p in self.out.glob("*.png"))
            (self.out / "summary.json").write_text(json.dumps(self.summary, ensure_ascii=False, indent=2))
            print(("PASS" if self.summary["ok"] else "FAIL") + f"  evidence: {self.out}", flush=True)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--serial", help="adb serial (default: the only connected device)")
    ap.add_argument("--url", help="game address the phone can reach, typed into the App's settings when the built-in"
                    " default is unreachable (e.g. https://<VPN-IP>:8861/?client=android)")
    ap.add_argument("--tether-port", type=int, default=0, help="carry the App's traffic over adb to this machine's preview"
                    " port (8861 = https) instead of the network; the App loads https://localhost:<--phone-port>/")
    ap.add_argument("--phone-port", type=int, default=8861, help="phone-side localhost port for --tether-port")
    ap.add_argument("--apk-url", default="http://127.0.0.1:8860/app/PokemonCiv.apk", help="where to download the APK")
    ap.add_argument("--download-page", help="also open this /app page in the phone's Chrome and screenshot it")
    ap.add_argument("--swipe", action="store_true", help="also test edge back swipes (switches to gesture navigation, restored)")
    ap.add_argument("--no-record", dest="record", action="store_false", help="skip the screen recording")
    ap.add_argument("--out", help="evidence directory (default reports/evidence/android-civ-<time>)")
    args = ap.parse_args()
    if args.tether_port:
        scheme = "https" if args.tether_port in (8861,) or args.tether_port % 10 == 1 else "http"
        args.url = args.url or f"{scheme}://localhost:{args.phone_port}/?client=android"
    elif not args.url:
        ap.error("--url or --tether-port is required")
    return CivShellRun(args).execute()


if __name__ == "__main__":
    sys.exit(main())
