# Changelog

## 0.1.1 - 2026-12-16

- Phone layout: on narrow screens the cards stack, each AI server becomes a small card, and
  the history shows one graph column.
- "No model is loaded" state: shows the free GPU memory and any idle app, with a link to open
  Unsloth Studio.
- History: a Clock graph. The AMD clock (hwmon sclk) and the NVIDIA clock (clocks.gr) are now
  read and saved; before, only Intel reported it, so older history has no clock values.
- AI servers card: finds llama-server, Ollama, vLLM, Basalt and Unsloth Studio by process
  name and shows the model, port, context size, GPU memory, uptime and user, with Stop and
  Force stop in a menu (confirmation first, own processes only) and a link to the service page.
  Servers started by Unsloth Studio are marked as managed and get an "Unload in Unsloth
  Studio" link instead, because Studio restarts a model server that is stopped from outside.
  Only a fixed list of flags is read from the command line, so API keys and tokens never
  reach the page.
- NVIDIA verified on a real card: RTX A4000 on Fedora 45, shown next to an AMD card in the
  same page.

## 0.1.0 - 2026-12-13

First release.

- Live GPU page for Cockpit: utilization, memory, temperature, power, fan, clock
  and the processes using the GPU, for AMD, NVIDIA and Intel.
- Saved history written by a small systemd user service (every 10 seconds,
  14 days by default), shown like Cockpit's "Metrics and history": hourly rows,
  spikes with the process responsible, day picker, graph visibility.
- Process names that belong to a systemd service link to Cockpit's Services page.
- Runs as the logged-in user only; history files are owner-only.
- Verified on real hardware: AMD Radeon AI PRO R9700 (amdgpu). NVIDIA and Intel
  are implemented and covered by tests with sample data, but not yet verified on
  real cards.
