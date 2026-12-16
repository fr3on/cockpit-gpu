# cockpit-gpu

A GPU page for the [Cockpit](https://cockpit-project.org/) web console on Linux. It shows
live utilization, memory, temperature, power, fan, clock and the processes using the GPU,
and keeps a saved history laid out like Cockpit's own "Metrics and history": hourly rows,
spikes with the process that caused them, graphs, a day picker.

It works with AMD, NVIDIA and Intel GPUs, runs as your own user (no root), has no
dependencies, and sends nothing anywhere.

> This is for the Linux Cockpit web console. It is unrelated to Scaleway's hosted
> "Cockpit" metrics service.

## Features

- **Live cards** for each GPU: utilization, VRAM, power against the card's limit,
  temperature, fan, clock, and the biggest GPU memory users. Process names that belong to
  a systemd service link to Cockpit's Services page.
- **AI servers.** Below the GPU cards, a card for each local model server found by process
  name: llama-server, Ollama, vLLM, Basalt and Unsloth Studio. It shows the model file, port,
  context size, GPU memory, how long it has been running and which user owns it, one row per
  server. A ⋮ menu on each row has **Stop** and **Force stop** (with a confirmation, and only
  for your own processes) and a link to its service page when it runs as a systemd service.
  A server that Unsloth Studio started is marked "Managed by Unsloth Studio": Studio restarts
  it when it stops, so the menu offers a link that opens Studio (on this machine's address,
  port 8888 unless Studio was started with another) to unload it there, instead of Stop.
- **Saved history.** A small systemd user service writes a sample every 10 seconds and keeps
  14 days. The page shows each hour as a row; an hour with a spike (utilization 70% or more,
  memory 90%, power 90% of the limit, temperature 85 °C) can be opened to see each spike
  with its start time, peak, duration and the process involved.
- **Peak today** rows on the cards, taken from the saved history.
- **Multiple GPUs** in one page, with a picker for the history.
- **Server time.** Hours are shown in the server's timezone, whatever your browser uses.

## Hardware support

| Vendor | Reads | Status |
| --- | --- | --- |
| AMD (amdgpu) | sysfs: `gpu_busy_percent`, `mem_info_vram_*`, hwmon | Verified on a Radeon AI PRO R9700 |
| NVIDIA | `nvidia-smi` | Verified on an RTX A4000 |
| Intel (i915, xe) | `intel_gpu_top -J`, sysfs, hwmon | Implemented, tested with sample output only |

Intel is not verified on a real card yet, and NVIDIA has been tested on one card. If you try
them on other cards, please open an issue with what you see (the output of
`python3 gpu/gpu-collect.py` is the most useful thing to include). Intel is the least
certain: `intel_gpu_top` usually needs extra permission, and some Arc cards do not report
VRAM through sysfs.

## Install

Needs Cockpit, Python 3, and systemd. Nothing else.

    git clone https://github.com/fr3on/cockpit-gpu.git
    cd cockpit-gpu
    sh install.sh

This copies the page to `~/.local/share/cockpit/gpu/`, installs and starts the
`cockpit-gpu-logger` systemd user service, and tries to enable "linger" so logging goes on
after you log out (it may ask for a password for that step, or print the command to run).
Then open Cockpit and look for **GPU** under Tools. If it is not in the sidebar yet, log out
of Cockpit and back in.

Remove it with `sh uninstall.sh`. Add `--purge` to delete the saved history as well.

## How it works

- `gpu/gpu-collect.py` is the whole backend. It prints one JSON document describing every
  GPU. Called with `--log DIR` it runs forever and appends one compact line per sample to
  `DIR/YYYY-MM-DD.jsonl` (default `~/.local/share/cockpit-gpu`), deleting files older than
  `--keep-days`. Change `--interval` and `--keep-days` in the service file.
- The page (`gpu/index.html`, `gpu.js`, `gpu.css`) sends the collector to Cockpit to run
  every few seconds for the live cards, and reads the history files for the timeline.
- Process memory comes from `/proc/<pid>/fdinfo` for AMD and Intel, and from
  `nvidia-smi` for NVIDIA. A GPU handle shared by several processes is counted once.
  The numbers are what the driver reports per process, so they can add up to a little more
  than the card's "used" figure because of shared buffers.

One history line looks like this:

    {"t":1797154317,"o":7200,"g":[{"id":"0000:63:00.0","u":0.0,"vu":31994,"vt":32624,
     "tp":28.0,"pw":10.0,"pc":300.0,"fn":889.0,"fq":null,"p":[["llama-server",31312]]}]}

`t` is the time, `o` the server's UTC offset in seconds, `u` utilization, `vu`/`vt` VRAM
used and total in MiB, `tp` temperature, `pw`/`pc` power and its limit in watts, `fn` fan,
`fq` clock, `p` the top three processes by GPU memory.

## Security

- It runs as the logged-in user and only lists that user's processes. It deliberately does
  **not** use Cockpit's "Administrative access": the collector lives in a folder you can
  write to, so running it as root would let any program running as you gain root.
- The history folder is mode 0700 and the files 0600, because they contain process names.
- Everything shown in the page is escaped, including process names, which any local user
  can choose freely.
- The AI servers card reads each server's command line, but shows only the model name, port
  and context size. Everything else on the command line, including API keys and tokens, is
  dropped, and the environment of a process is never read.
- No network access, no dependencies, nothing is sent anywhere.

See [SECURITY.md](SECURITY.md) for the full list and how to report a problem.

## Troubleshooting

- **GPU is not in the sidebar.** Log out of Cockpit and in again. Check
  `ls ~/.local/share/cockpit/gpu`.
- **"No saved history yet".** Check the logger: `systemctl --user status cockpit-gpu-logger`
  and `ls -l ~/.local/share/cockpit-gpu`.
- **Logging stops after you log out or reboot.** Run `sudo loginctl enable-linger $USER`.
- **Intel shows no utilization.** `intel_gpu_top` needs permission to read performance
  counters (see its documentation); without it only the clock and sysfs values are shown.
- **A process is missing.** Only your own processes are listed. Processes that belong to no
  systemd service (for example something started from a terminal) are shown, but not linked.
- **Power graph is empty.** It is drawn against the card's power limit; cards that do not
  report a limit have no power graph.

## Limitations

- Per-process memory only; there is no per-process utilization, because drivers do not
  expose it in a common way.
- The AI servers card finds servers by process name and sees only your own processes. An
  Ollama service that runs as its own `ollama` user does not appear, and it cannot show
  which models Ollama has loaded, because that needs a call to its local API (the page
  makes no network calls). A server renamed or started through a wrapper may be missed.
- Hours that include a daylight-saving change are drawn with the current UTC offset.
- The history lives on the machine in plain files; it is not sent to Cockpit's metrics
  store (PCP).

## Development

    make test

runs the Python tests, the page render test (also under a very different browser timezone)
and syntax checks. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT, see [LICENSE](LICENSE).
