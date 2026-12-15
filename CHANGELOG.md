# Changelog

## Unreleased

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
