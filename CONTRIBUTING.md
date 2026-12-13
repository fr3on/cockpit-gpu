# Contributing

Thanks for helping. This project is small on purpose: one Python collector, one page.

## Run the tests

    python3 -m unittest discover -s tests      # collector, logger, security
    node tests/render_check.js                 # renders the page with fake data
    TZ=Pacific/Kiritimati node tests/render_check.js   # same, with a very different browser timezone

`make test` runs all three. No packages need installing; the collector uses only the
Python standard library and the page uses no JavaScript libraries.

## Adding or fixing a GPU vendor

The collector (`gpu/gpu-collect.py`) turns each source into the same dictionary:
`id`, `vendor`, `name`, `pci`, `util`, `vram_used`, `vram_total`, `temp`, `power`,
`power_cap`, `fan`, `fan_unit`, `freq`, `processes`. Anything a driver does not report is
`None`. The page and the history never need to know which vendor a value came from.

Please include a test with real sample output from the tool or sysfs files you parse
(`tests/test_collect.py` has examples). Output from real NVIDIA or Intel hardware is the
most useful contribution right now, because those paths are only tested with samples.

## Rules

- Keep the collector standard-library only and the page dependency-free.
- Never run the collector with elevated privileges (see SECURITY.md).
- Escape every dynamic value with `esc()` before it goes into HTML.
- Do not use inline `style="..."` attributes; Cockpit's content security policy may block
  them. Set sizes from script (see `applyWidths`).
- Keep the hour row height in `gpu/gpu.css` (`.g-hrow`) equal to `ROW_H` in `gpu/gpu.js`.
