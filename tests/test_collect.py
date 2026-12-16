import importlib.util
import time
import json
import os
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("gc", os.path.join(HERE, "..", "gpu", "gpu-collect.py"))
gc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gc)


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)


def fake_card(root, card, vendor, pci, **files):
    dev = os.path.join(root, card, "device")
    write(os.path.join(dev, "vendor"), vendor)
    write(os.path.join(dev, "device"), "0x7551")
    write(os.path.join(dev, "uevent"), "DRIVER=x\nPCI_SLOT_NAME=%s\n" % pci)
    for name, value in files.items():
        write(os.path.join(dev, name.replace("__", "/")), value)
    return dev


class NvidiaTest(unittest.TestCase):
    def test_parse_csv(self):
        line = "0, 00000000:01:00.0, NVIDIA RTX A2000, 37, 1024, 6144, 55, 30.5, 70.00, [N/A]"
        g = gc.parse_nvidia(line)[0]
        self.assertEqual(g["name"], "NVIDIA RTX A2000")
        self.assertEqual(g["pci"], "0000:01:00.0")
        self.assertEqual(g["util"], 37.0)
        self.assertEqual(g["vram_used"], 1024 * 1048576)
        self.assertEqual(g["power_cap"], 70.0)
        self.assertIsNone(g["fan"])

    def test_empty(self):
        self.assertEqual(gc.parse_nvidia(""), [])
        self.assertEqual(gc.parse_nvidia(None), [])


class AmdTest(unittest.TestCase):
    def test_sysfs_values(self):
        with tempfile.TemporaryDirectory() as root:
            dev = fake_card(root, "card1", "0x1002", "0000:03:00.0",
                            gpu_busy_percent="42", mem_info_vram_used="2147483648",
                            mem_info_vram_total="34359738368",
                            hwmon__hwmon3__temp1_input="61000",
                            hwmon__hwmon3__power1_average="95000000",
                            hwmon__hwmon3__power1_cap="300000000",
                            hwmon__hwmon3__fan1_input="1450")
            os.makedirs(os.path.join(root, "card1-DP-1"))  # connector, must be ignored
            devices = gc.drm_devices(root)
            self.assertEqual(len(devices), 1)
            g = gc.amd_gpu(devices[0])
            self.assertEqual(g["util"], 42.0)
            self.assertEqual(g["vram_total"], 34359738368.0)
            self.assertEqual(g["temp"], 61.0)
            self.assertEqual(g["power"], 95.0)
            self.assertEqual(g["power_cap"], 300.0)
            self.assertEqual(g["fan"], 1450.0)
            self.assertEqual(g["pci"], "0000:03:00.0")


class FdinfoTest(unittest.TestCase):
    def test_process_memory_and_dedupe(self):
        with tempfile.TemporaryDirectory() as proc:
            info = ("pos:\t0\ndrm-driver:\tamdgpu\ndrm-pdev:\t0000:03:00.0\n"
                    "drm-client-id:\t7\ndrm-memory-vram:\t2048 KiB\n")
            write(os.path.join(proc, "100", "fdinfo", "5"), info)
            write(os.path.join(proc, "100", "fdinfo", "6"), info)  # same client, dup fd
            write(os.path.join(proc, "100", "comm"), "python3\n")
            write(os.path.join(proc, "200", "fdinfo", "3"), "flags:\t02\n")  # not drm
            res = gc.scan_fdinfo(proc)
            self.assertEqual(res["0000:03:00.0"][100]["vram"], 2048 * 1024)
            self.assertEqual(res["0000:03:00.0"][100]["name"], "python3")
            self.assertNotIn(200, res["0000:03:00.0"])

    def test_shared_client_counted_once(self):
        with tempfile.TemporaryDirectory() as proc:
            info = ("drm-driver:\tamdgpu\ndrm-pdev:\t0000:03:00.0\n"
                    "drm-client-id:\t9\ndrm-memory-vram:\t1024 KiB\n")
            for pid in (1, 1151, 12209):  # systemd, logind and the real owner
                write(os.path.join(proc, str(pid), "fdinfo", "7"), info)
                write(os.path.join(proc, str(pid), "comm"), "p%d\n" % pid)
            res = gc.scan_fdinfo(proc)["0000:03:00.0"]
            self.assertEqual(list(res), [12209])
            self.assertEqual(res[12209]["vram"], 1024 * 1024)

    def test_several_handles_in_one_process_use_largest(self):
        with tempfile.TemporaryDirectory() as proc:
            for fd, (client, kib) in enumerate([("1", 30000), ("2", 31000)]):
                write(os.path.join(proc, "50", "fdinfo", str(fd + 3)),
                      "drm-driver:\tamdgpu\ndrm-pdev:\t0000:03:00.0\ndrm-client-id:\t%s\n"
                      "drm-memory-vram:\t%d KiB\n" % (client, kib))
            res = gc.scan_fdinfo(proc)["0000:03:00.0"]
            self.assertEqual(res[50]["vram"], 31000 * 1024)   # not 61000 KiB

    def test_process_memory_clamped_to_card(self):
        g = {"vendor": "amd", "pci": "0000:03:00.0", "vram_total": 1000.0, "processes": []}
        gc.attach_processes([g], {"0000:03:00.0": {9: {"name": "x", "vram": 5000}}})
        self.assertEqual(g["processes"][0]["vram"], 1000.0)

    def test_process_memory_capped_at_memory_in_use(self):
        g = {"vendor": "amd", "pci": "0000:03:00.0", "vram_total": 32624.0, "vram_used": 31994.0, "processes": []}
        gc.attach_processes([g], {"0000:03:00.0": {9: {"name": "llama-server", "vram": 32624.0}}})
        self.assertEqual(g["processes"][0]["vram"], 31994.0)

    def test_amdgpu_double_named_counter_is_not_added_twice(self):
        # real fdinfo of llama-server on the R9700: the same number under two names
        info = ("drm-driver:\tamdgpu\ndrm-client-id:\t70\ndrm-pdev:\t0000:63:00.0\n"
                "drm-total-gtt:\t16544 KiB\ndrm-total-vram:\t32063940 KiB\ndrm-resident-vram:\t32063940 KiB\n"
                "drm-memory-vram:\t32063940 KiB\ndrm-memory-gtt: \t16532 KiB\n")
        with tempfile.TemporaryDirectory() as proc:
            write(os.path.join(proc, "32068", "fdinfo", "7"), info)
            res = gc.scan_fdinfo(proc)["0000:63:00.0"]
            self.assertEqual(res[32068]["vram"], 32063940 * 1024)      # not 2 x

    def test_vram_counter_families(self):
        k = 1024
        self.assertEqual(gc.handle_vram({"memory-vram": 5 * k, "total-vram": 5 * k}), 5 * k)   # amdgpu
        self.assertEqual(gc.handle_vram({"total-vram0": 3 * k, "total-vram1": 4 * k}), 7 * k)   # xe, two regions
        self.assertEqual(gc.handle_vram({"total-local0": 9 * k}), 9 * k)                         # i915
        self.assertEqual(gc.handle_vram({}), 0)

    def test_collect_end_to_end(self):
        with tempfile.TemporaryDirectory() as root:
            drm, proc = os.path.join(root, "drm"), os.path.join(root, "proc")
            fake_card(drm, "card0", "0x1002", "0000:03:00.0", gpu_busy_percent="10",
                      mem_info_vram_used="1048576", mem_info_vram_total="4194304")
            write(os.path.join(proc, "1", "fdinfo", "4"),
                  "drm-driver:\tamdgpu\ndrm-pdev:\t0000:03:00.0\ndrm-client-id:\t1\n"
                  "drm-memory-vram:\t1 MiB\n")
            out = gc.collect(drm, proc)
            self.assertEqual(len(out["gpus"]), 1)
            self.assertEqual(out["gpus"][0]["processes"][0]["vram"], 1048576)
            json.dumps(out)  # must be serialisable


class IntelTest(unittest.TestCase):
    def test_parse_gpu_top_stream(self):
        text = ('[\n{"period":{"duration":1},"frequency":{"requested":0,"actual":0},'
                '"engines":{"Render/3D/0":{"busy":0.0}}},\n'
                '{"period":{"duration":1},"frequency":{"requested":900,"actual":850.5},'
                '"engines":{"Render/3D/0":{"busy":23.5},"Video/0":{"busy":4.0}}},\n'
                '{"period":{"dur')  # last object cut off by timeout
        r = gc.parse_intel_gpu_top(text)
        self.assertEqual(r["util"], 23.5)
        self.assertEqual(r["freq"], 850.5)

    def test_no_output(self):
        self.assertIsNone(gc.parse_intel_gpu_top(""))


class LoggerTest(unittest.TestCase):
    def test_compact_record(self):
        data = {"gpus": [{"id": "card1", "util": 41.26, "vram_used": 3 * 1048576, "vram_total": 8 * 1048576,
                          "temp": 60.04, "power": 120.5, "power_cap": 300.0, "fan": 900.0, "freq": None,
                          "processes": [{"pid": 1, "name": "python3", "vram": 2 * 1048576}] * 5}], "errors": []}
        rec = gc.compact(data, 1700000000.9)
        g = rec["g"][0]
        self.assertEqual(rec["t"], 1700000000)
        self.assertEqual((g["u"], g["vu"], g["vt"], g["pc"]), (41.3, 3, 8, 300.0))
        self.assertIsNone(g["fq"])
        self.assertEqual(len(g["p"]), 3)          # only the top 3 processes are stored
        json.dumps(rec)

    def test_prune_old_days(self):
        import time
        with tempfile.TemporaryDirectory() as d:
            now = time.time()
            def name(days_ago):
                return time.strftime("%Y-%m-%d", time.localtime(now - days_ago * 86400)) + ".jsonl"
            for n in (0, 3, 20, 40):
                write(os.path.join(d, name(n)), "{}\n")
            write(os.path.join(d, "notes.txt"), "keep")
            gc.prune(d, 14, now)
            left = sorted(os.listdir(d))
            self.assertIn(name(0), left)
            self.assertIn(name(3), left)
            self.assertNotIn(name(20), left)
            self.assertNotIn(name(40), left)
            self.assertIn("notes.txt", left)


class ServiceLinkTest(unittest.TestCase):
    def _cg(self, proc, pid, path):
        write(os.path.join(proc, str(pid), "cgroup"), "0::%s\n" % path)

    def test_units(self):
        with tempfile.TemporaryDirectory() as proc:
            self._cg(proc, 1, "/user.slice/user-1000.slice/user@1000.service/session.slice/org.gnome.Shell@wayland.service")
            self._cg(proc, 2, "/system.slice/unsloth-studio.service")
            self._cg(proc, 3, "/user.slice/user-1000.slice/session-3.scope")
            self._cg(proc, 4, "/user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-term.scope")
            self.assertEqual(gc.unit_for_pid(1, proc), {"unit": "org.gnome.Shell@wayland.service", "owner": "user"})
            self.assertEqual(gc.unit_for_pid(2, proc), {"unit": "unsloth-studio.service", "owner": "system"})
            self.assertIsNone(gc.unit_for_pid(3, proc))   # login session, no service
            self.assertIsNone(gc.unit_for_pid(4, proc))   # app scope under the user manager
            self.assertIsNone(gc.unit_for_pid(99, proc))  # no cgroup file


class ReviewFixesTest(unittest.TestCase):
    def test_gpu_id_is_pci_address_and_keeps_card_name(self):
        with tempfile.TemporaryDirectory() as root:
            fake_card(root, "card1", "0x1002", "0000:63:00.0", gpu_busy_percent="5",
                      mem_info_vram_used="1", mem_info_vram_total="2")
            g = gc.amd_gpu(gc.drm_devices(root)[0])
            self.assertEqual(g["id"], "0000:63:00.0")   # stable across reboots
            self.assertEqual(g["card"], "card1")        # old logs used this

    def test_nvidia_clock_is_read_when_present(self):
        self.assertEqual(gc.parse_nvidia("0, 00000000:01:00.0, RTX, 1, 1, 2, 3, 4, 5, 6, 1815")[0]["freq"], 1815)
        self.assertIsNone(gc.parse_nvidia("0, 00000000:01:00.0, RTX, 1, 1, 2, 3, 4, 5, 6")[0]["freq"])

    def test_amd_clock_comes_from_hwmon_in_hz(self):
        with tempfile.TemporaryDirectory() as dev:
            h = os.path.join(dev, "hwmon", "hwmon3"); os.makedirs(h)
            open(os.path.join(h, "freq1_input"), "w").write("2350000000\n")
            self.assertEqual(gc.hwmon_values(dev)["freq"], 2350)
            open(os.path.join(h, "freq1_input"), "w").write("0\n")
            self.assertEqual(gc.hwmon_values(dev)["freq"], 0)

    def test_nvidia_id_is_pci_address(self):
        g = gc.parse_nvidia("0, 00000000:01:00.0, RTX, 1, 1, 2, 3, 4, 5, 6")[0]
        self.assertEqual((g["id"], g["card"]), ("0000:01:00.0", "nvidia0"))

    def test_zero_watts_is_a_reading_not_missing(self):
        with tempfile.TemporaryDirectory() as root:
            dev = fake_card(root, "card1", "0x1002", "0000:63:00.0",
                            hwmon__hwmon3__power1_average="0", hwmon__hwmon3__power1_input="7000000")
            self.assertEqual(gc.hwmon_values(dev)["power"], 0.0)

    def test_bad_nvidia_process_line_is_skipped(self):
        from unittest import mock
        gpus = gc.parse_nvidia("0, 00000000:01:00.0, RTX, 1, 1, 2, 3, 4, 5, 6")
        text = ("00000000:01:00.0, notapid, broken, 10\n"
                "00000000:01:00.0, 77, python3, 512\n")
        with mock.patch.object(gc, "_run", return_value=text), \
             mock.patch.object(gc, "unit_for_pid", return_value=None):
            gc.nvidia_processes(gpus)
        self.assertEqual([p["pid"] for p in gpus[0]["processes"]], [77])

    def test_only_gpu_file_descriptors_are_read(self):
        with tempfile.TemporaryDirectory() as proc:
            info = ("drm-driver:\tamdgpu\ndrm-pdev:\t0000:03:00.0\ndrm-client-id:\t%s\n"
                    "drm-memory-vram:\t%d KiB\n")
            write(os.path.join(proc, "5", "fdinfo", "3"), info % ("1", 1000))
            write(os.path.join(proc, "5", "fdinfo", "4"), info % ("2", 9999))
            os.makedirs(os.path.join(proc, "5", "fd"))
            os.symlink("/dev/dri/renderD128", os.path.join(proc, "5", "fd", "3"))
            os.symlink("/etc/hosts", os.path.join(proc, "5", "fd", "4"))   # not a GPU handle
            res = gc.scan_fdinfo(proc)["0000:03:00.0"]
            self.assertEqual(res[5]["vram"], 1000 * 1024)

    def test_logged_record_carries_server_utc_offset(self):
        rec = gc.compact({"gpus": []}, 1700000000)
        self.assertIsInstance(rec["o"], int)
        self.assertEqual(rec["o"], time.localtime(1700000000).tm_gmtoff)


class SecurityTest(unittest.TestCase):
    def test_odd_unit_names_are_not_linked(self):
        bad = ["a b.service", "x#y.service", "x?owner=root.service", "..\\evil.service",
               "x" * 300 + ".service", "ok.service/../../x", "evil\\.service"]
        with tempfile.TemporaryDirectory() as proc:
            for i, name in enumerate(bad):
                write(os.path.join(proc, str(100 + i), "cgroup"), "0::/system.slice/%s\n" % name)
            for i, name in enumerate(bad):
                u = gc.unit_for_pid(100 + i, proc)
                self.assertTrue(u is None or gc.UNIT_NAME.match(u["unit"]), (name, u))
            write(os.path.join(proc, "7", "cgroup"), "0::/system.slice/dbus-broker.service\n")
            self.assertEqual(gc.unit_for_pid(7, proc)["unit"], "dbus-broker.service")
            write(os.path.join(proc, "8", "cgroup"), "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-x@1.service\n")
            self.assertEqual(gc.unit_for_pid(8, proc)["unit"], "app-x@1.service")

    def test_history_files_are_owner_only_and_not_followed_through_symlinks(self):
        import stat
        with tempfile.TemporaryDirectory() as d:
            now = time.time()
            gc.append_record(d, {"t": int(now), "g": []}, now)
            files = [f for f in os.listdir(d) if f.endswith(".jsonl")]
            self.assertEqual(len(files), 1)
            self.assertEqual(stat.S_IMODE(os.stat(os.path.join(d, files[0])).st_mode), 0o600)
            # a planted symlink in place of today's file must not be written through
            victim = os.path.join(d, "victim.txt")
            write(victim, "keep")
            name = files[0]
            os.remove(os.path.join(d, name))
            os.symlink(victim, os.path.join(d, name))
            with self.assertRaises(OSError):
                gc.append_record(d, {"t": int(now), "g": []}, now)
            self.assertEqual(open(victim).read(), "keep")


def fake_proc(root, pid, comm, args, start_ticks=90000, ppid=0):
    write(os.path.join(root, str(pid), "comm"), comm + "\n")
    with open(os.path.join(root, str(pid), "cmdline"), "wb") as f:
        f.write("\0".join(args).encode() + b"\0")
    # fields after the ")" start at field 3; field 22 (start time) is the 20th of them
    write(os.path.join(root, str(pid), "stat"),
          "%d (%s) %s\n" % (pid, comm, " ".join(["S", str(ppid)] + ["0"] * 17 + [str(start_ticks)])))
    write(os.path.join(root, "uptime"), "1000.00 2000.00\n")


class AiServerTest(unittest.TestCase):
    def find(self, proc, gpus=None):
        return gc.ai_servers(gpus or [], proc, clk=100)

    def test_llama_server_details_and_no_secrets(self):
        with tempfile.TemporaryDirectory() as proc:
            fake_proc(proc, 100, "llama-server",
                      ["llama-server", "-m", "/home/u/models/Qwen4-35B.gguf", "--port", "58997",
                       "--api-key", "sk-secret-123", "--hf-token", "hf_abc", "-c", "262144"])
            fake_proc(proc, 101, "llama-server", ["llama-server", "--model=/m/x.gguf", "--api-key=sk-other-456"])
            found = self.find(proc)
            text = json.dumps(found)
            self.assertNotIn("sk-secret", text)
            self.assertNotIn("sk-other", text)
            self.assertNotIn("hf_abc", text)
            self.assertNotIn("/home/u", text)
            by_pid = {s["pid"]: s for s in found}
            self.assertEqual(by_pid[100]["model"], "Qwen4-35B.gguf")
            self.assertEqual(by_pid[100]["port"], 58997)
            self.assertEqual(by_pid[100]["ctx"], 262144)
            self.assertEqual(by_pid[100]["label"], "llama-server")
            self.assertEqual(by_pid[101]["model"], "x.gguf")
            self.assertEqual(by_pid[101]["port"], 8080)   # llama-server's own default

    def test_huggingface_repo_name_is_kept_whole(self):
        with tempfile.TemporaryDirectory() as proc:
            fake_proc(proc, 100, "llama-server", ["llama-server", "-hf", "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M"])
            self.assertEqual(self.find(proc)[0]["model"], "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M")

    def test_ollama_server_and_runner(self):
        with tempfile.TemporaryDirectory() as proc:
            fake_proc(proc, 100, "ollama", ["ollama", "serve"])
            fake_proc(proc, 101, "ollama", ["ollama", "runner", "--model", "/x/blobs/sha256-abc", "--port", "40111"])
            kinds = {s["pid"]: s for s in self.find(proc)}
            self.assertEqual(kinds[100]["kind"], "ollama")
            self.assertEqual(kinds[101]["kind"], "ollama-runner")
            self.assertIsNone(kinds[101]["model"])   # a blob hash is no use to a reader

    def test_vllm_and_plain_python(self):
        with tempfile.TemporaryDirectory() as proc:
            fake_proc(proc, 100, "python3", ["python3", "-m", "vllm.entrypoints.openai.api_server", "--model", "org/m", "--port", "9000"])
            fake_proc(proc, 101, "python3", ["/usr/bin/python3", "/usr/bin/vllm", "serve", "org/other"])
            fake_proc(proc, 102, "python3", ["python3", "-", "--model", "not/a/server"])
            found = {s["pid"]: s for s in self.find(proc)}
            self.assertEqual(sorted(found), [100, 101])
            self.assertEqual((found[100]["model"], found[100]["port"]), ("org/m", 9000))
            self.assertEqual((found[101]["model"], found[101]["port"]), ("org/other", 8000))

    def test_hostile_values_are_cleaned(self):
        with tempfile.TemporaryDirectory() as proc:
            fake_proc(proc, 100, "llama-server",
                      ["llama-server", "-m", "a\x1b[31mb" + "x" * 500 + ".gguf", "--port", "99999", "-c", "-5"])
            s = self.find(proc)[0]
            self.assertNotIn("\x1b", s["model"])
            self.assertLessEqual(len(s["model"]), 120)
            self.assertEqual(s["port"], 8080)      # out of range: falls back to the default
            self.assertIsNone(s["ctx"])

    def test_age_and_gpu_memory(self):
        with tempfile.TemporaryDirectory() as proc:
            fake_proc(proc, 100, "llama-server", ["llama-server"], start_ticks=90000)   # started at 900 s
            gpus = [{"vram_total": 10000, "processes": [{"pid": 100, "vram": 5000, "name": "llama-server"}]},
                    {"vram_total": 20000, "processes": [{"pid": 100, "vram": 1000, "name": "llama-server"}]},
                    {"vram_total": 40000, "processes": []}]   # a card the server does not use
            s = self.find(proc, gpus)[0]
            self.assertEqual(s["age"], 100)
            self.assertEqual(s["start"], 90000)   # lets the page check it is still the same process
            self.assertEqual(s["vram"], 6000)
            self.assertEqual(s["vram_total"], 30000)

    def test_service_of_a_server_is_reported(self):
        with tempfile.TemporaryDirectory() as proc:
            fake_proc(proc, 100, "llama-server", ["llama-server"])
            write(os.path.join(proc, "100", "cgroup"), "0::/system.slice/llama.service\n")
            fake_proc(proc, 101, "llama-server", ["llama-server"])   # no cgroup file: not a service
            found = {s["pid"]: s for s in self.find(proc)}
            self.assertEqual(found[100]["service"], {"unit": "llama.service", "owner": "system"})
            self.assertIsNone(found[101]["service"])

    def test_server_started_by_unsloth_studio_is_marked_as_managed(self):
        with tempfile.TemporaryDirectory() as proc:
            fake_proc(proc, 50, "unsloth", ["unsloth", "studio", "-p", "9000", "-H", "0.0.0.0"])
            fake_proc(proc, 100, "llama-server", ["llama-server", "-m", "/m/a.gguf"], ppid=50)
            fake_proc(proc, 101, "llama-server", ["llama-server", "-m", "/m/b.gguf"], ppid=1)
            found = {s["pid"]: s for s in self.find(proc)}
            self.assertEqual(found[100]["managed_by"], {"label": "Unsloth Studio", "port": 9000})
            self.assertIsNone(found[101]["managed_by"])
            self.assertIsNone(found[50]["managed_by"])
            self.assertEqual(found[50]["port"], 9000)
            self.assertNotIn("_ppid", json.dumps(found))

    def test_short_port_flag_only_counts_for_studio(self):
        with tempfile.TemporaryDirectory() as proc:
            fake_proc(proc, 100, "llama-server", ["llama-server", "-p", "9999"])   # -p is a prompt here, not a port
            self.assertEqual(self.find(proc)[0]["port"], 8080)

    def test_studio_default_port(self):
        with tempfile.TemporaryDirectory() as proc:
            fake_proc(proc, 50, "unsloth", ["unsloth", "studio"])
            self.assertEqual(self.find(proc)[0]["port"], 8888)

    def test_nothing_found_and_bad_files(self):
        with tempfile.TemporaryDirectory() as proc:
            write(os.path.join(proc, "5", "comm"), "llama-server\n")   # no cmdline file
            fake_proc(proc, 6, "bash", ["bash"])
            self.assertEqual(self.find(proc), [])

    def test_collect_reports_ai_servers(self):
        with tempfile.TemporaryDirectory() as root:
            drm, proc = os.path.join(root, "drm"), os.path.join(root, "proc")
            os.makedirs(drm)
            fake_proc(proc, 100, "unsloth", ["unsloth", "studio"])
            out = gc.collect(drm, proc)
            self.assertEqual([s["kind"] for s in out["ai_servers"]], ["studio"])
            json.dumps(out)


if __name__ == "__main__":
    unittest.main()
