#!/usr/bin/env python3
"""Collect GPU stats for AMD, NVIDIA and Intel and print one JSON document.

Standard library only. AMD and per-process numbers come from sysfs and
/proc (no extra tools). NVIDIA uses nvidia-smi. Intel uses sysfs plus
intel_gpu_top when it is installed and allowed to run.
"""
__version__ = "0.1.0"

import functools
import glob
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time

VENDORS = {"0x1002": "amd", "0x10de": "nvidia", "0x8086": "intel"}
MIB = 1024 * 1024
UNITS = {"b": 1, "kib": 1024, "mib": MIB, "gib": 1024 * MIB}


def _read(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return None


def _num(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _scale(value, factor):
    return None if value is None else value * factor


def _run(cmd, timeout=5):
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return out.stdout if out.returncode == 0 else None


def norm_pci(value):
    """'00000000:01:00.0' and '0000:01:00.0' both become '0000:01:00.0'."""
    return value.strip().lower()[-12:] if value else None


# ---------- NVIDIA ----------

NV_FIELDS = ("index,pci.bus_id,name,utilization.gpu,memory.used,memory.total,"
             "temperature.gpu,power.draw,power.limit,fan.speed,clocks.gr")


def parse_nvidia(text):
    gpus = []
    for line in (text or "").strip().splitlines():
        p = [x.strip() for x in line.split(",")]
        if len(p) < 10:
            continue
        gpus.append({
            "vendor": "nvidia", "id": norm_pci(p[1]) or "nvidia" + p[0], "card": "nvidia" + p[0],
            "pci": norm_pci(p[1]),
            "name": p[2], "util": _num(p[3]),
            "vram_used": _scale(_num(p[4]), MIB), "vram_total": _scale(_num(p[5]), MIB),
            "temp": _num(p[6]), "power": _num(p[7]), "power_cap": _num(p[8]),
            "fan": _num(p[9]), "fan_unit": "%", "freq": _num(p[10]) if len(p) > 10 else None, "processes": [],
        })
    return gpus


def nvidia_gpus():
    if not shutil.which("nvidia-smi"):
        return []
    return parse_nvidia(_run(["nvidia-smi", "--query-gpu=" + NV_FIELDS,
                              "--format=csv,noheader,nounits"]))


def nvidia_processes(gpus):
    text = _run(["nvidia-smi", "--query-compute-apps=gpu_bus_id,pid,process_name,used_memory",
                 "--format=csv,noheader,nounits"])
    by_pci = {g["pci"]: g for g in gpus}
    for line in (text or "").strip().splitlines():
        p = [x.strip() for x in line.split(",")]
        if len(p) < 4 or norm_pci(p[0]) not in by_pci:
            continue
        try:
            pid = int(p[1])
        except ValueError:
            continue
        by_pci[norm_pci(p[0])]["processes"].append(
            {"pid": pid, "name": p[2], "vram": _scale(_num(p[3]), MIB), "service": unit_for_pid(pid)})


# ---------- DRM devices (sysfs) ----------

def drm_devices(drm_root="/sys/class/drm"):
    found = []
    for card in sorted(glob.glob(os.path.join(drm_root, "card[0-9]*"))):
        if "-" in os.path.basename(card):
            continue
        dev = os.path.join(card, "device")
        vendor = VENDORS.get(_read(os.path.join(dev, "vendor")))
        if not vendor:
            continue
        slot = None
        for line in (_read(os.path.join(dev, "uevent")) or "").splitlines():
            if line.startswith("PCI_SLOT_NAME="):
                slot = norm_pci(line.split("=", 1)[1])
        found.append({"card": os.path.basename(card), "dev": dev, "vendor": vendor,
                      "pci": slot, "devid": _read(os.path.join(dev, "device"))})
    return found


@functools.lru_cache(maxsize=32)
def pci_name(slot, fallback):
    """Marketing name from lspci when available."""
    if slot and shutil.which("lspci"):
        out = _run(["lspci", "-s", slot, "-mm"])
        if out:
            try:
                fields = shlex.split(out.strip().splitlines()[0])
            except ValueError:
                fields = []
            if len(fields) > 3:
                m = re.search(r"\[([^\]]+)\]\s*$", fields[3])
                return m.group(1) if m else fields[3]
    return fallback


def hwmon_values(dev):
    base = glob.glob(os.path.join(dev, "hwmon", "hwmon*"))
    if not base:
        return {}
    h = base[0]
    power = _num(_read(os.path.join(h, "power1_average")))
    if power is None:
        power = _num(_read(os.path.join(h, "power1_input")))
    cap = _num(_read(os.path.join(h, "power1_cap")))
    return {
        "temp": _scale(_num(_read(os.path.join(h, "temp1_input"))), 1 / 1000),
        "power": _scale(power, 1 / 1e6), "power_cap": _scale(cap, 1 / 1e6),
        "fan": _num(_read(os.path.join(h, "fan1_input"))),
        # graphics clock (sclk), reported in Hz; 0 while the card is asleep
        "freq": _scale(_num(_read(os.path.join(h, "freq1_input"))), 1 / 1e6),
    }


def base_gpu(d, label):
    hw = hwmon_values(d["dev"])
    return {
        "vendor": d["vendor"], "id": d["pci"] or d["card"], "card": d["card"], "pci": d["pci"],
        "name": pci_name(d["pci"], "%s GPU %s" % (label, d["devid"] or "")),
        "util": None, "vram_used": None, "vram_total": None,
        "temp": hw.get("temp"), "power": hw.get("power"), "power_cap": hw.get("power_cap"),
        "fan": hw.get("fan"), "fan_unit": "rpm", "freq": hw.get("freq"), "processes": [],
    }


def amd_gpu(d):
    g = base_gpu(d, "AMD")
    g["util"] = _num(_read(os.path.join(d["dev"], "gpu_busy_percent")))
    g["vram_used"] = _num(_read(os.path.join(d["dev"], "mem_info_vram_used")))
    g["vram_total"] = _num(_read(os.path.join(d["dev"], "mem_info_vram_total")))
    return g


def parse_intel_gpu_top(text):
    """Return the highest engine busy % from the last complete JSON sample."""
    samples, depth, start = [], 0, None
    for i, ch in enumerate(text or ""):
        if ch == "{":
            if depth == 0:
                start = i
            depth += 1
        elif ch == "}" and depth:
            depth -= 1
            if depth == 0:
                try:
                    samples.append(json.loads(text[start:i + 1]))
                except ValueError:
                    pass
    if not samples:
        return None
    sample = samples[-1]
    busy = [e.get("busy") for e in sample.get("engines", {}).values()
            if isinstance(e, dict) and e.get("busy") is not None]
    return {"util": max(busy) if busy else None,
            "freq": (sample.get("frequency") or {}).get("actual")}


def intel_gpu(d):
    g = base_gpu(d, "Intel")
    dev = "/dev/dri/" + d["card"]
    if shutil.which("intel_gpu_top"):
        try:
            out = subprocess.run(["intel_gpu_top", "-J", "-s", "500", "-d", "drm:" + dev],
                                 capture_output=True, text=True, timeout=3).stdout
        except subprocess.TimeoutExpired as e:
            out = e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or "")
        except OSError:
            out = ""
        top = parse_intel_gpu_top(out)
        if top:
            g["util"], g["freq"] = top["util"], top["freq"]
    if g["freq"] is None:
        parent = os.path.dirname(d["dev"])
        for path in (os.path.join(parent, "gt_act_freq_mhz"),
                     os.path.join(d["dev"], "tile0", "gt0", "freq0", "cur_freq")):
            g["freq"] = _num(_read(path))
            if g["freq"] is not None:
                break
    # discrete Arc cards expose VRAM size here on some kernels
    g["vram_total"] = _num(_read(os.path.join(d["dev"], "mem_info_vram_total")))
    g["vram_used"] = _num(_read(os.path.join(d["dev"], "mem_info_vram_used")))
    return g


# ---------- per-process GPU memory from /proc/<pid>/fdinfo ----------

VRAM_KEYS = re.compile(r"^drm-(memory-vram|total-vram\d*|total-local\d*):\s+(\d+)\s*(\w*)")


def handle_vram(counters):
    """Video memory of one DRM handle, in bytes, from its fdinfo counters.

    Drivers name the same number differently, and amdgpu reports it twice
    (drm-memory-vram and drm-total-vram), so counters must not be added together.
    Use the first family that is present: amdgpu's drm-memory-vram, then xe's
    drm-total-vram<N> (one per memory region, added), then i915's drm-total-local<N>.
    """
    for family in (r"memory-vram", r"total-vram\d*", r"total-local\d*"):
        found = [v for k, v in counters.items() if re.fullmatch(family, k)]
        if found:
            return sum(found)
    return 0


def scan_fdinfo(proc_root="/proc"):
    """{pci: {pid: {'name': comm, 'vram': bytes}}} for amdgpu, i915 and xe.

    A DRM client (one open of the GPU) can show up in several processes
    because file descriptors are inherited or passed (systemd, logind).
    Each client is counted once, for the process with the highest pid.
    """
    clients = {}  # (pci, client id) -> (pid, vram)
    for fddir in glob.glob(os.path.join(proc_root, "[0-9]*", "fdinfo")):
        pid = int(fddir.split(os.sep)[-2])
        try:
            names = os.listdir(fddir)
        except OSError:
            continue
        fd_root = os.path.join(os.path.dirname(fddir), "fd")
        for fd in names:
            try:
                target = os.readlink(os.path.join(fd_root, fd))
            except OSError:
                target = None
            if target is not None and not target.startswith("/dev/dri/"):
                continue  # not a GPU handle, skip the expensive read
            text = _read(os.path.join(fddir, fd))
            if not text or "drm-driver" not in text:
                continue
            pci, client, counters = None, None, {}
            for line in text.splitlines():
                if line.startswith("drm-pdev:"):
                    pci = norm_pci(line.split(":", 1)[1])
                elif line.startswith("drm-client-id:"):
                    client = line.split(":", 1)[1].strip()
                else:
                    m = VRAM_KEYS.match(line)
                    if m:
                        counters[m.group(1)] = int(m.group(2)) * UNITS.get(m.group(3).lower() or "kib", 1024)
            vram = handle_vram(counters)
            if not pci:
                continue
            key = (pci, client if client is not None else "%d/%s" % (pid, fd))
            if key not in clients or pid > clients[key][0]:
                clients[key] = (pid, vram)
    result = {}
    for (pci, _client), (pid, vram) in clients.items():
        comm = _read(os.path.join(proc_root, str(pid), "comm")) or str(pid)
        entry = result.setdefault(pci, {}).setdefault(pid, {"name": comm, "vram": 0})
        # A process often opens the GPU several times (runtime, compute and render
        # handles) and each handle reports the same shared buffers, so adding them
        # up can exceed the card's memory. Use the largest handle instead.
        entry["vram"] = max(entry["vram"], vram)
    return result


USER_MANAGER = re.compile(r"^user@\d+\.service$")
# Unit names are shown as links, and a user can create cgroups with arbitrary names,
# so only well-formed service names are passed on.
UNIT_NAME = re.compile(r"^[A-Za-z0-9:_.@-]{1,200}\.service$")


def unit_for_pid(pid, proc_root="/proc"):
    """Systemd service a process runs in: {'unit': 'x.service', 'owner': 'user'|'system'} or None.

    Reads the cgroup path. Processes in a login session or an app scope
    (no service of their own) return None.
    """
    text = _read(os.path.join(proc_root, str(pid), "cgroup"))
    if not text:
        return None
    path = text.splitlines()[0].split(":", 2)[-1]
    parts = [x for x in path.split("/") if x]
    owner = "user" if any(USER_MANAGER.match(x) for x in parts) else "system"
    services = [x for x in parts if UNIT_NAME.match(x) and not USER_MANAGER.match(x)]
    if not services:
        return None
    return {"unit": services[-1], "owner": owner}


def attach_processes(gpus, fdinfo):
    by_pci = {g["pci"]: g for g in gpus if g["pci"]}
    for pci, procs in fdinfo.items():
        g = by_pci.get(pci)
        if not g or g["vendor"] == "nvidia":
            continue
        for pid, info in procs.items():
            vram = info["vram"] or None
            # No process can hold more than the card has in use right now. The driver's
            # per-process figure can include shared or mapped buffers, so treat it as an
            # upper bound and cap it (at the card's total when "used" is unknown).
            limit = g.get("vram_used") or g.get("vram_total")
            if vram and limit:
                vram = min(vram, limit)
            g["processes"].append({"pid": pid, "name": info["name"], "vram": vram,
                                   "service": unit_for_pid(pid)})


# ---------- local AI servers ----------
#
# Finds model servers by process name and shows a few facts about each. The command
# line of a process is untrusted and may hold secrets (--api-key, --hf-token), so it
# is never passed on as text: only the flags listed in FLAGS are read, one value each,
# and every value is cleaned first. The environment of a process is never read.

MODEL_FLAGS = ("-m", "--model", "-hf", "--hf-repo")
PORT_FLAGS = ("--port",)
STUDIO_PORT_FLAGS = ("--port", "-p")   # Unsloth Studio takes -p; in other servers -p means something else
CTX_FLAGS = ("-c", "--ctx-size")
# kind -> (label, default port or None)
AI_KINDS = {
    "llama-server": ("llama-server", 8080),
    "ollama": ("Ollama server", None),
    "ollama-runner": ("Ollama model runner", None),
    "vllm": ("vLLM", 8000),
    "basalt": ("Basalt", None),
    "studio": ("Unsloth Studio", 8888),
}
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def clean_value(value, path_ok=True, limit=120):
    """A flag value made safe to show: no control characters, paths cut to the file name."""
    value = _CONTROL.sub("", value or "").strip()
    if path_ok and (value.startswith(("/", "./", "../", "~")) or value.lower().endswith(".gguf")):
        value = value.rstrip("/").rsplit("/", 1)[-1]
    return value[:limit] or None


def flag_value(args, names):
    """Value of the first of `names` found in args, as '--flag value' or '--flag=value'."""
    for i, a in enumerate(args):
        for n in names:
            if a == n and i + 1 < len(args):
                return args[i + 1]
            if n.startswith("--") and a.startswith(n + "="):
                return a[len(n) + 1:]
    return None


def int_flag(args, names, low, high):
    v = flag_value(args, names)
    try:
        n = int(v)
    except (TypeError, ValueError):
        return None
    return n if low <= n <= high else None


def classify_ai(comm, args):
    """Kind of AI server a process is, or None. `args` is the command line split on NUL."""
    if comm == "llama-server":
        return "llama-server"
    if comm == "ollama":
        return "ollama-runner" if len(args) > 1 and args[1] == "runner" else "ollama"
    if comm == "basalt":
        return "basalt"
    if comm == "unsloth":
        return "studio"
    if comm.startswith("python"):
        for a in args[:4]:
            if a.rsplit("/", 1)[-1] == "vllm" or a.startswith("vllm.entrypoints"):
                return "vllm"
    return None


def ai_details(kind, args):
    """Model, port and context size for one server, from the allowed flags only."""
    model = None
    if kind in ("llama-server", "basalt"):
        v = flag_value(args, MODEL_FLAGS)
        model = clean_value(v) if v else None
    elif kind == "vllm":
        v = flag_value(args, ("--model",))
        if v is None and "serve" in args:
            rest = args[args.index("serve") + 1:]
            v = next((a for a in rest if not a.startswith("-")), None)
        model = clean_value(v) if v else None
    port = int_flag(args, STUDIO_PORT_FLAGS if kind == "studio" else PORT_FLAGS, 1, 65535)
    if port is None:
        port = AI_KINDS[kind][1]
    return {"model": model, "port": port, "ctx": int_flag(args, CTX_FLAGS, 1, 100000000)}


def process_times(pid, proc_root="/proc", clk=None):
    """(seconds since the process started, its start time in clock ticks), or (None, None).

    The start tick identifies one process for good: a pid can be reused by a later process,
    but never with the same start tick.
    """
    stat = _read(os.path.join(proc_root, str(pid), "stat"))
    up = _read(os.path.join(proc_root, "uptime"))
    if not stat or not up:
        return None, None
    try:
        start = int(stat.rsplit(")", 1)[1].split()[19])
        now = float(up.split()[0])
    except (IndexError, ValueError):
        return None, None
    clk = clk or os.sysconf("SC_CLK_TCK")
    return max(0, int(now - start / clk)), start


def parent_pid(pid, proc_root="/proc"):
    """Pid of the process that started this one, or None."""
    stat = _read(os.path.join(proc_root, str(pid), "stat"))
    try:
        return int(stat.rsplit(")", 1)[1].split()[1])
    except (AttributeError, IndexError, ValueError):
        return None


def owner_name(pid, proc_root="/proc"):
    try:
        uid = os.stat(os.path.join(proc_root, str(pid))).st_uid
    except OSError:
        return None, None
    try:
        import pwd
        return pwd.getpwuid(uid).pw_name, uid
    except (ImportError, KeyError):
        return str(uid), uid


def ai_servers(gpus, proc_root="/proc", clk=None):
    """Local model servers found by process name, with the GPU memory each one holds."""
    vram, card = {}, {}   # memory held per pid, and the total memory of the cards it uses
    for g in gpus:
        seen = set()
        for p in g["processes"]:
            vram[p["pid"]] = vram.get(p["pid"], 0) + (p["vram"] or 0)
            if p["pid"] not in seen:
                seen.add(p["pid"])
                card[p["pid"]] = card.get(p["pid"], 0) + (g.get("vram_total") or 0)
    me = os.getpid()
    found = []
    for d in glob.glob(os.path.join(proc_root, "[0-9]*")):
        pid = int(os.path.basename(d))
        if pid == me:
            continue
        comm = _read(os.path.join(d, "comm"))
        if not comm or not (comm in ("llama-server", "ollama", "basalt", "unsloth") or comm.startswith("python")):
            continue
        try:
            with open(os.path.join(d, "cmdline"), "rb") as f:
                raw = f.read(8192)
        except OSError:
            continue
        args = raw.decode("utf-8", "replace").split("\0")
        kind = classify_ai(comm, args)
        if not kind:
            continue
        user, uid = owner_name(pid, proc_root)
        age, start = process_times(pid, proc_root, clk)
        entry = {"kind": kind, "label": AI_KINDS[kind][0], "pid": pid, "user": clean_value(user, False, 32),
                 "own": uid == os.getuid(), "age": age, "start": start, "service": unit_for_pid(pid, proc_root),
                 "vram": vram.get(pid) or None, "vram_total": card.get(pid) or None}
        entry.update(ai_details(kind, args))
        entry["_ppid"] = parent_pid(pid, proc_root)
        found.append(entry)
    # A server started by another AI app (Unsloth Studio) is restarted by that app when it
    # stops, so say who manages it and where that app listens.
    by_pid = {e["pid"]: e for e in found}
    for e in found:
        parent = by_pid.get(e.pop("_ppid", None))
        e["managed_by"] = ({"label": parent["label"], "port": parent["port"]}
                           if parent and parent["kind"] == "studio" and e["kind"] != "studio" else None)
    found.sort(key=lambda s: (s["vram"] or 0, -s["pid"]), reverse=True)
    return found


# ---------- main ----------

def collect(drm_root="/sys/class/drm", proc_root="/proc"):
    errors, gpus = [], []
    nv = nvidia_gpus()
    if nv:
        nvidia_processes(nv)
    gpus.extend(nv)
    nv_pci = {g["pci"] for g in nv}
    for d in drm_devices(drm_root):
        if d["vendor"] == "nvidia":
            if d["pci"] not in nv_pci:
                errors.append("NVIDIA GPU %s found but nvidia-smi is missing or failed" % d["pci"])
            continue
        gpus.append(amd_gpu(d) if d["vendor"] == "amd" else intel_gpu(d))
    attach_processes(gpus, scan_fdinfo(proc_root))
    for g in gpus:
        g["processes"].sort(key=lambda p: p["vram"] or 0, reverse=True)
    return {"gpus": gpus, "errors": errors, "ai_servers": ai_servers(gpus, proc_root)}


# ---------- history logging ----------

def _mb(v):
    return None if v is None else int(v / MIB)


def _rnd(v, d=1):
    return None if v is None else round(v, d)


def compact(data, now):
    """One small JSON record per sample, for the history files."""
    gpus = []
    for g in data["gpus"]:
        gpus.append({
            "id": g["id"], "u": _rnd(g["util"]), "vu": _mb(g["vram_used"]), "vt": _mb(g["vram_total"]),
            "tp": _rnd(g["temp"]), "pw": _rnd(g["power"]), "pc": _rnd(g["power_cap"], 0),
            "fn": _rnd(g["fan"], 0), "fq": _rnd(g["freq"], 0),
            "p": [[p["name"], _mb(p["vram"])] for p in g["processes"][:3]],
        })
    return {"t": int(now), "o": time.localtime(now).tm_gmtoff, "g": gpus}


def prune(directory, keep_days, now):
    """Delete YYYY-MM-DD.jsonl files older than keep_days."""
    cutoff = time.strftime("%Y-%m-%d", time.localtime(now - keep_days * 86400))
    for path in glob.glob(os.path.join(directory, "????-??-??.jsonl")):
        if os.path.basename(path)[:10] < cutoff:
            try:
                os.remove(path)
            except OSError:
                pass


def append_record(directory, record, now):
    """Append one sample to today's file. Owner-only permissions; never follows a symlink."""
    name = time.strftime("%Y-%m-%d", time.localtime(now)) + ".jsonl"
    flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(os.path.join(directory, name), flags, 0o600)
    with os.fdopen(fd, "a") as f:
        f.write(json.dumps(record, separators=(",", ":")) + "\n")


def log_loop(directory, interval, keep_days):
    # process names and memory use are not for other users on the machine
    os.makedirs(directory, mode=0o700, exist_ok=True)
    os.chmod(directory, 0o700)
    last_prune = 0
    while True:
        started = time.time()
        try:
            append_record(directory, compact(collect(), started), started)
            if started - last_prune > 3600:
                prune(directory, keep_days, started)
                last_prune = started
        except Exception as ex:  # keep logging through transient errors
            print("gpu logger error: %s" % ex, file=sys.stderr, flush=True)
        time.sleep(max(1.0, interval - (time.time() - started)))


def main(argv):
    import argparse
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--version", action="version", version=__version__)
    ap.add_argument("--log", metavar="DIR", help="run forever, appending samples to DIR/YYYY-MM-DD.jsonl")
    ap.add_argument("--interval", type=float, default=10.0, help="seconds between samples (default 10)")
    ap.add_argument("--keep-days", type=int, default=14, help="days of history to keep (default 14)")
    args = ap.parse_args(argv)
    if args.log:
        log_loop(os.path.expanduser(args.log), args.interval, args.keep_days)
    else:
        json.dump(collect(), sys.stdout)


if __name__ == "__main__":
    main(sys.argv[1:])
