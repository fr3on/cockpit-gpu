// Renders the page with fake live data and fake saved history in Node (no browser).
const fs = require('fs');
const root = require('path').resolve(__dirname, '..');
const els = { notes: {}, live: { addEventListener() {} }, history: {}, 'crumb-overview': { addEventListener() {} } };
const clicks = {};
els.history.querySelectorAll = sel => {
    if (sel !== 'button.g-caret') return [];
    const keys = [...(els.history.innerHTML || '').matchAll(/class="g-caret" data-key="([^"]+)"/g)].map(m => m[1]);
    return keys.map(k => ({ getAttribute: () => k, addEventListener: (ev, fn) => { clicks[k] = fn; } }));
};
global.window = { localStorage: { getItem: k => null, setItem() {} } };
global.document = { getElementById: id => els[id], querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
global.fetch = () => Promise.resolve({ text: () => Promise.resolve('#') });
global.setInterval = () => 0;
const now = Math.floor(Date.now() / 1000);
const OFF = 7200;   // server is UTC+2; the test runs with TZ set to something very different
const sd = new Date((now + OFF) * 1000);
const iso = sd.getUTCFullYear() + '-' + String(sd.getUTCMonth() + 1).padStart(2, '0') + '-' + String(sd.getUTCDate()).padStart(2, '0');
const lines = [];
for (let t = now - 3 * 3600; t <= now; t += 10) {
    const busy = (t % 3600) < 900;
    lines.push(JSON.stringify({ t, o: OFF, g: [{ id: 'card1', u: busy ? 95 : 2, vu: busy ? 30000 : 500, vt: 32000, tp: busy ? 80 : 30, pw: busy ? 250 : 9, pc: 300, fn: 900, fq: null, p: [['python3', busy ? 28000 : 100]] }] }));
}
const live = { errors: [], gpus: [{ vendor: 'amd', id: '0000:63:00.0', card: 'card1', pci: '0000:63:00.0', name: 'Radeon AI PRO R9700', util: 3, vram_used: 5e8, vram_total: 3.4e10, temp: 26, power: 9, power_cap: 300, fan: 889, fan_unit: 'rpm', freq: null, processes: [{ pid: 9, name: '<img src=x onerror=alert(1)>', vram: 1e6, service: { unit: 'x"><script>alert(2)</script>.service', owner: 'user' } },
        { pid: 7, name: 'gnome-shell', vram: 8e8, service: { unit: 'org.gnome.Shell@wayland.service', owner: 'user' } }, { pid: 8, name: 'python3', vram: 1e8, service: null }] }] };
global.cockpit = { spawn(args) {
    const cmd = args[0] === 'sh' ? args[2] : 'live';
    const out = cmd.startsWith('ls ') ? iso + '.jsonl\n' : cmd.startsWith('cat ') ? lines.join('\n') + '\n' : JSON.stringify(live);
    const p = Promise.resolve(out); p.input = () => {};
    return p; } };
eval(fs.readFileSync(root + '/gpu/gpu.js', 'utf8'));
setTimeout(() => {
    const h = els.history.innerHTML || '';
    const expectRows = Math.floor(((now + OFF) % 86400) / 3600) + 1;
    const gotRows = (h.match(/class="g-hrow[ "]/g) || []).length;
    console.log('server-time rows: expected', expectRows, 'got', gotRows);
    if (expectRows !== gotRows) process.exitCode = 1;
    console.log('history len', h.length, '| rows', (h.match(/class="g-hrow[ "]/g) || []).length,
        '| rows with events', (h.match(/g-hrow has/g) || []).length, '| charts', (h.match(/g-hchart"/g) || []).length,
        '| polygons', (h.match(/<polygon/g) || []).length, '| NaN/undefined', /NaN|undefined/.test(h));
    console.log((h.match(/g-evd">[^<]*/g) || []).slice(0, 2).join('\n'));
    const note = els.notes.innerHTML || '';
    console.log('page warnings:', note ? note : 'none');
    if (note) process.exitCode = 1;
    const lv = els.live.innerHTML || '';
    console.log('links', (lv.match(/data-unit=/g) || []).length, '| plain', (lv.match(/not a systemd service/g) || []).length);
    console.log('hostile name escaped:', !/<img src=x|<script>alert/.test(lv) && lv.includes('&lt;img src=x'),
        '| bad unit not linked:', !/data-unit="x/.test(lv));
    if (/<img src=x|<script>alert/.test(lv) || /data-unit="x/.test(lv)) process.exitCode = 1;
    console.log('live cards', ((els.live.innerHTML || '').match(/class="g-card"/g) || []).length);
    const first = Object.keys(clicks)[0];
    clicks[first]();   // open the first hour that has spikes
    const h2 = els.history.innerHTML;
    console.log('expanded: sub rows', (h2.match(/class="g-sub"/g) || []).length, '| fine grid lines', (h2.match(/class="fine"/g) || []).length,
        '| svg heights', [...new Set([...h2.matchAll(/height="(\d+)"/g)].map(m => m[1]))].join(','), '| NaN', /NaN|undefined/.test(h2));
    console.log((h2.match(/g-sub"><span[^]*?<\/div>/) || [''])[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));
}, 200);
