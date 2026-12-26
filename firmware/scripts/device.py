# /// script
# requires-python = ">=3.11"
# dependencies = ["pyserial==3.5", "pillow==11.3.0"]
# ///
"""USB tool for the pocket. Usage: uv run firmware/scripts/device.py <command>

  provision [--ssid-file F --password-file F]   send Wi-Fi, gateway address, certificate and pairing code
  status                                        print the device state
  text <words>                                  submit a typed request
  talk <seconds>                                record as if the talk button were held
  tap <x> <y>                                   touch the screen (ignored while an approval is shown)
  swipe <left|right|up|down>                    swipe on the robot
  shot <file.png>                               save the screen
  watch <seconds>                               print device logs
"""
import getpass, glob, json, os, subprocess, sys, time
from pathlib import Path
import serial

ROOT = Path(__file__).resolve().parents[2]


def connect():
    ports = [os.environ["POCKET_PORT"]] if "POCKET_PORT" in os.environ else glob.glob("/dev/cu.usbserial-*") + glob.glob("/dev/cu.wchusbserial*")
    if len(ports) != 1:
        sys.exit(f"Expected one device, found {ports}. Set POCKET_PORT.")
    # DTR and RTS stay as the driver sets them: changing one at a time resets the board.
    s = serial.Serial(ports[0], 115200, timeout=0.2)
    # If opening the port did reset it, wait until it has started.
    if any(line.startswith("rst:") for line in lines(s, 0.7)):
        for line in lines(s, 5):
            if line.startswith("AgentPocket"): break
    return s


def lines(s, seconds):
    end, buf = time.time() + seconds, b""
    while time.time() < end:
        buf += s.read(4096)
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            yield line.decode("utf8", "replace").strip()


def send(s, message):
    s.write(json.dumps(message).encode() + b"\n")


def shot(s, path):
    from PIL import Image
    send(s, {"cmd": "shot"})
    data, on = "", False
    for line in lines(s, 60):
        if line == "SHOT": on = True
        elif line == "END": break
        elif on: data += line
    raw, px = bytes.fromhex(data), bytearray()
    for i in range(0, len(raw), 4):
        n, c = int.from_bytes(raw[i:i + 2], "big"), int.from_bytes(raw[i + 2:i + 4], "big")
        px += bytes(((c >> 11) * 255 // 31, (c >> 5 & 63) * 255 // 63, (c & 31) * 255 // 31)) * n
    Image.frombytes("RGB", (320, 240), bytes(px)).save(path)


def main():
    if len(sys.argv) < 2: sys.exit(__doc__)
    cmd, args = sys.argv[1], sys.argv[2:]
    if cmd == "provision":
        opt = dict(zip(args[::2], args[1::2]))
        read = lambda f: Path(f).read_text().rstrip("\r\n")
        ssid = read(opt["--ssid-file"]) if "--ssid-file" in opt else input("Wi-Fi name (2.4 GHz): ")
        password = read(opt["--password-file"]) if "--password-file" in opt else getpass.getpass("Wi-Fi password: ")
        out = subprocess.run(["node", str(ROOT / "scripts/pocket.ts"), "bundle"], capture_output=True, text=True, check=True).stdout
        s = connect()
        send(s, {"cmd": "provision", "ssid": ssid, "pass": password, **json.loads(out)})
        for line in lines(s, 45):
            print(line)
            if line.startswith("welcome"): return
        sys.exit("The device did not connect")
    s = connect()
    if cmd == "status": send(s, {"cmd": "status"}); wait = 2
    elif cmd == "text": send(s, {"cmd": "text", "text": " ".join(args)}); wait = 1
    elif cmd == "talk": send(s, {"cmd": "talk", "ms": int(float(args[0]) * 1000)}); wait = 1
    elif cmd == "tap": send(s, {"cmd": "tap", "x": int(args[0]), "y": int(args[1])}); wait = 1
    elif cmd == "swipe":
        dx, dy = {"left": (-90, 0), "right": (90, 0), "up": (0, -90), "down": (0, 90)}[args[0]]
        send(s, {"cmd": "swipe", "dx": dx, "dy": dy}); wait = 1
    elif cmd == "shot": shot(s, args[0]); return
    elif cmd == "watch": wait = float(args[0])
    else: sys.exit(__doc__)
    for line in lines(s, wait): print(line, flush=True)


main()
