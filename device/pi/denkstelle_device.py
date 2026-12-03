#!/usr/bin/env python3
"""Denkstelle capture client for a Raspberry Pi (Zero 2 W and up).

One "call": trigger -> greeting -> beep -> record until stop -> spool WAV -> upload in the background.
Implements the contract in docs/DEVICE_API.md: one UUID per recording, raw PCM WAV body, X-Content-SHA256,
X-Consent, retry with the same ID until the server answers 2xx.

Dependencies: Python 3.9+ (stdlib only), ALSA tools (arecord, aplay). Optional: gpiozero for a GPIO button,
ffplay or mpg123 for non-WAV greetings, espeak-ng to read the question aloud when no greeting is uploaded.

Configuration comes from environment variables (see env.example) and can be overridden on the command line.
"""
from __future__ import annotations

import argparse
import array
import hashlib
import io
import json
import math
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
import wave
from pathlib import Path

LOG_PREFIX = "[denkstelle]"


def log(*parts: object) -> None:
    print(LOG_PREFIX, *parts, flush=True)


# --------------------------------------------------------------------------------------------- server API

class Api:
    def __init__(self, base_url: str, key: str, timeout: float = 60.0):
        self.base = base_url.rstrip("/")
        self.key = key
        self.timeout = timeout

    def _request(self, method: str, path: str, body: bytes | None = None, headers: dict | None = None):
        req = urllib.request.Request(self.base + path, data=body, method=method)
        req.add_header("Authorization", f"Bearer {self.key}")
        for k, v in (headers or {}).items():
            req.add_header(k, v)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    def config(self) -> dict:
        status, body = self._request("GET", "/api/device/config")
        if status != 200:
            raise RuntimeError(f"config request failed: HTTP {status} {body[:200]!r}")
        return json.loads(body)

    def upload(self, path: Path, recording_id: str) -> tuple[int, dict]:
        data = path.read_bytes()
        status, body = self._request("POST", "/api/device/recordings", data, {
            "Content-Type": "audio/wav",
            "X-Recording-Id": recording_id,
            "X-Content-SHA256": hashlib.sha256(data).hexdigest(),
            "X-Consent": "capture_analysis",
        })
        try:
            parsed = json.loads(body) if body else {}
        except ValueError:
            parsed = {"raw": body[:200].decode("utf-8", "replace")}
        return status, parsed

    def fetch(self, url: str) -> bytes:
        req = urllib.request.Request(url)
        if url.startswith(self.base):
            req.add_header("Authorization", f"Bearer {self.key}")
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            return resp.read()


# ------------------------------------------------------------------------------------------ spool/upload

class Uploader(threading.Thread):
    """Uploads finished WAVs from the spool. A file leaves the spool only after a 2xx, or is moved to
    rejected/ when the server says retrying cannot help (kept, never deleted, so a wrong key or a closed
    project does not lose recordings)."""

    def __init__(self, api: Api, spool: Path, interval: float = 30.0):
        super().__init__(daemon=True)
        self.api, self.spool, self.interval = api, spool, interval
        self.rejected = spool / "rejected"
        self.rejected.mkdir(parents=True, exist_ok=True)
        self.wake = threading.Event()

    def run(self) -> None:
        while True:
            self.flush()
            self.wake.wait(self.interval)
            self.wake.clear()

    def flush(self) -> None:
        for f in sorted(self.spool.glob("*.wav")):
            rid = f.stem
            try:
                status, resp = self.api.upload(f, rid)
            except Exception as e:  # network down, DNS, timeout: keep the file, try later
                log(f"upload {rid} deferred: {e}")
                return
            if 200 <= status < 300:
                log(f"upload {rid} ok ({status}{', duplicate' if resp.get('duplicate') else ''})")
                f.unlink(missing_ok=True)
            elif resp.get("retryable") is False:
                log(f"upload {rid} rejected ({status} {resp.get('error')}): {resp.get('message')}; kept in rejected/")
                f.rename(self.rejected / f.name)
                (self.rejected / f"{rid}.json").write_text(json.dumps({"status": status, **resp}, indent=2))
            else:
                log(f"upload {rid} failed ({status} {resp.get('error')}), will retry")


# ------------------------------------------------------------------------------------------------ audio

def tone_wav(freq: float, ms: int, rate: int = 16000, volume: float = 0.3) -> bytes:
    n = int(rate * ms / 1000)
    fade = max(1, int(rate * 0.01))
    samples = array.array("h", (
        int(32767 * volume * min(1.0, i / fade, (n - i) / fade) * math.sin(2 * math.pi * freq * i / rate))
        for i in range(n)))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(samples.tobytes())
    return buf.getvalue()


class Player:
    def __init__(self, device: str | None, cache: Path):
        self.device = device
        self.cache = cache
        self.cache.mkdir(parents=True, exist_ok=True)

    def _aplay(self, data: bytes) -> None:
        cmd = ["aplay", "-q"] + (["-D", self.device] if self.device else []) + ["-"]
        subprocess.run(cmd, input=data, check=False)

    def beep(self, freq: float, ms: int) -> None:
        self._aplay(tone_wav(freq, ms))

    def file(self, path: Path) -> bool:
        if path.read_bytes()[:4] == b"RIFF":
            self._aplay(path.read_bytes())
            return True
        if shutil.which("ffplay"):
            subprocess.run(["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet", str(path)], check=False)
            return True
        if shutil.which("mpg123"):
            subprocess.run(["mpg123", "-q"] + (["-a", self.device] if self.device else []) + [str(path)], check=False)
            return True
        log("greeting is not WAV and neither ffplay nor mpg123 is installed; skipping it")
        return False

    def say(self, text: str) -> None:
        if shutil.which("espeak-ng"):
            subprocess.run(["espeak-ng", text], check=False)
        else:
            log(f"(no greeting audio; question is: {text})")

    def greeting(self, api: Api, cfg: dict) -> None:
        g = cfg.get("greeting") or {}
        url = g.get("url")
        if not url:
            self.say(g.get("text") or "")
            return
        cached = self.cache / ("greeting-" + hashlib.sha1(url.encode()).hexdigest()[:16])
        if not cached.exists():
            try:
                cached.write_bytes(api.fetch(url))
            except Exception as e:
                log(f"could not fetch greeting: {e}")
                self.say(g.get("text") or "")
                return
        self.file(cached)


def rms(chunk: bytes) -> float:
    a = array.array("h")
    a.frombytes(chunk[: len(chunk) - len(chunk) % 2])
    if not a:
        return 0.0
    return math.sqrt(sum(s * s for s in a) / len(a))


class Recorder:
    """Records via arecord into <spool>/<uuid>.wav.part, renamed to .wav only when complete, so the
    uploader never sees a half-written file. Stops on the trigger, on trailing silence after speech, or
    at the server's maximum duration."""

    def __init__(self, args: argparse.Namespace):
        self.a = args

    def record(self, spool: Path, max_s: float, min_ms: int, stop: threading.Event) -> Path | None:
        a = self.a
        rid = str(uuid.uuid4())
        part = spool / f"{rid}.wav.part"
        cmd = ["arecord", "-q", "-f", "S16_LE", "-r", str(a.rate), "-c", str(a.channels), "-t", "raw"]
        if a.capture_device:
            cmd[1:1] = ["-D", a.capture_device]
        chunk_bytes = int(a.rate * 0.1) * 2 * a.channels  # 100 ms
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
        frames = 0
        floor = None
        calib: list[float] = []
        heard_speech = False
        quiet_since = None
        reason = "max duration"
        try:
            with wave.open(str(part), "wb") as w:
                w.setnchannels(a.channels)
                w.setsampwidth(2)
                w.setframerate(a.rate)
                while True:
                    chunk = proc.stdout.read(chunk_bytes)
                    if not chunk:
                        reason = "recorder ended"
                        break
                    w.writeframes(chunk)
                    frames += len(chunk) // (2 * a.channels)
                    elapsed = frames / a.rate  # audio time, not wall time: arecord may deliver buffered audio in bursts
                    level = rms(chunk)
                    if floor is None:
                        calib.append(level)
                        if len(calib) >= 5:  # first 0.5 s after the beep = room noise floor
                            floor = max(sorted(calib)[len(calib) // 2], a.min_floor)
                    elif a.silence_stop > 0:
                        if level > floor * a.speech_factor:
                            heard_speech, quiet_since = True, None
                        elif heard_speech and level < floor * a.silence_factor:
                            quiet_since = quiet_since or elapsed
                            if elapsed - quiet_since >= a.silence_stop:
                                reason = "silence"
                                break
                        else:
                            quiet_since = None
                    if stop.is_set():
                        reason = "trigger"
                        break
                    if elapsed >= max_s:
                        break
        finally:
            proc.terminate()
            proc.wait(timeout=5)
        dur_ms = frames * 1000 // a.rate
        if dur_ms < min_ms or (a.silence_stop > 0 and not heard_speech and reason != "trigger"):
            log(f"discarded {dur_ms} ms recording (stopped by {reason}, speech={'yes' if heard_speech else 'no'})")
            part.unlink(missing_ok=True)
            return None
        final = spool / f"{rid}.wav"
        part.rename(final)
        log(f"recorded {dur_ms / 1000:.1f} s -> {final.name} (stopped by {reason})")
        return final


# ---------------------------------------------------------------------------------------------- triggers

class EnterTrigger:
    """Desk testing: press Enter to start, Enter again to stop."""

    def __init__(self):
        self.pressed = threading.Event()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        for _ in sys.stdin:
            self.pressed.set()

    def wait_start(self) -> None:
        log("press Enter to start a recording")
        self.pressed.wait()
        self.pressed.clear()


class GpioTrigger:
    """A momentary button between the GPIO pin and GND: press to start, press again to stop."""

    def __init__(self, pin: int):
        from gpiozero import Button  # imported here so desk testing works without it
        self.button = Button(pin, pull_up=True, bounce_time=0.05)
        self.pressed = threading.Event()
        self.button.when_pressed = self.pressed.set

    def wait_start(self) -> None:
        log("waiting for button press")
        self.pressed.wait()
        self.pressed.clear()


# ------------------------------------------------------------------------------------------------- main

FALLBACK_CONFIG = {"greeting": {"url": None, "text": ""}, "beep": {"frequencyHz": 880, "durationMs": 300},
                   "recording": {"maxDurationSeconds": 180, "minDurationMs": 1000}}


def load_config(api: Api, cache: Path) -> dict:
    """Fresh config when online; the last good one when offline, so recording works with flaky venue Wi-Fi."""
    path = cache / "config.json"
    try:
        cfg = api.config()
        path.write_text(json.dumps(cfg))
        return cfg
    except Exception as e:
        log(f"using cached config ({e})")
        try:
            return json.loads(path.read_text())
        except Exception:
            return FALLBACK_CONFIG


def main() -> None:
    env = os.environ.get
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--url", default=env("DENKSTELLE_URL"), help="app base URL, e.g. https://denkstelle.example")
    p.add_argument("--key", default=env("DENKSTELLE_KEY"), help="device credential dk_... (npm run devices -- create)")
    p.add_argument("--spool", default=env("DENKSTELLE_SPOOL", "/var/spool/denkstelle"))
    p.add_argument("--trigger", choices=["enter", "gpio"], default=env("DENKSTELLE_TRIGGER", "enter"))
    p.add_argument("--gpio-pin", type=int, default=int(env("DENKSTELLE_GPIO_PIN", "17")))
    p.add_argument("--capture-device", default=env("DENKSTELLE_CAPTURE_DEVICE"), help="ALSA device, e.g. plughw:1,0 (arecord -l)")
    p.add_argument("--playback-device", default=env("DENKSTELLE_PLAYBACK_DEVICE"))
    p.add_argument("--rate", type=int, default=int(env("DENKSTELLE_RATE", "16000")))
    p.add_argument("--channels", type=int, choices=[1, 2], default=int(env("DENKSTELLE_CHANNELS", "1")))
    p.add_argument("--no-greeting", action="store_true", default=env("DENKSTELLE_NO_GREETING") == "1",
                   help="skip greeting playback (question printed on the poster, or no speaker attached)")
    p.add_argument("--silence-stop", type=float, default=float(env("DENKSTELLE_SILENCE_STOP", "3")),
                   help="stop after this many seconds of quiet following speech; 0 = only trigger/max duration")
    p.add_argument("--speech-factor", type=float, default=float(env("DENKSTELLE_SPEECH_FACTOR", "3.0")),
                   help="level above noise floor x this counts as speech (lower it for whispering)")
    p.add_argument("--silence-factor", type=float, default=float(env("DENKSTELLE_SILENCE_FACTOR", "1.8")))
    p.add_argument("--min-floor", type=float, default=float(env("DENKSTELLE_MIN_FLOOR", "30")))
    p.add_argument("--meter", action="store_true", help="print live input levels to help tune the factors, then exit")
    a = p.parse_args()

    if a.meter:
        return meter(a)
    if not a.url or not a.key:
        p.error("DENKSTELLE_URL and DENKSTELLE_KEY (or --url/--key) are required")

    spool = Path(a.spool)
    cache = spool / "cache"
    cache.mkdir(parents=True, exist_ok=True)
    for stale in spool.glob("*.wav.part"):  # power cut mid-recording: the header is unfinished, drop it
        stale.unlink()

    api = Api(a.url, a.key)
    uploader = Uploader(api, spool)
    uploader.start()
    player = Player(a.playback_device, cache)
    recorder = Recorder(a)
    trigger = GpioTrigger(a.gpio_pin) if a.trigger == "gpio" else EnterTrigger()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))

    while True:
        trigger.wait_start()
        cfg = load_config(api, cache)
        if not a.no_greeting:
            player.greeting(api, cfg)
        beep = cfg.get("beep") or {}
        player.beep(beep.get("frequencyHz", 880), beep.get("durationMs", 300))
        trigger.pressed.clear()  # a press during the greeting must not end the recording at once
        rec = cfg.get("recording") or {}
        path = recorder.record(spool, rec.get("maxDurationSeconds", 180), rec.get("minDurationMs", 1000), trigger.pressed)
        trigger.pressed.clear()
        if path:
            player.beep(660, 150)
            uploader.wake.set()


def meter(a: argparse.Namespace) -> None:
    cmd = ["arecord", "-q", "-f", "S16_LE", "-r", str(a.rate), "-c", str(a.channels), "-t", "raw"]
    if a.capture_device:
        cmd[1:1] = ["-D", a.capture_device]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    log("speak, whisper, stay quiet; Ctrl-C to stop")
    try:
        while chunk := proc.stdout.read(int(a.rate * 0.1) * 2 * a.channels):
            level = rms(chunk)
            print(f"{level:8.0f} " + "#" * min(70, int(level / 50)), flush=True)
    except KeyboardInterrupt:
        pass
    finally:
        proc.terminate()


if __name__ == "__main__":
    main()
