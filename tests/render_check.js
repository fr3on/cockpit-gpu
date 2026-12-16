// Renders the page with fake live data and fake saved history in Node (no browser).
const fs = require('fs');
const root = require('path').resolve(__dirname, '..');
const liveClicks = [], docClicks = [], spawned = [];
const els = { notes: {}, live: { addEventListener(ev, fn) { if (ev === 'click') liveClicks.push(fn); } }, history: {}, 'crumb-overview': { addEventListener() {} } };
const clicks = {};
els.history.querySelectorAll = sel => {
    if (sel !== 'button.g-caret') return [];
    const keys = [...(els.history.innerHTML || '').matchAll(/class="g-caret" data-key="([^"]+)"/g)].map(m => m[1]);
    return keys.map(k => ({ getAttribute: () => k, addEventListener: (ev, fn) => { clicks[k] = fn; } }));
};
global.window = { location: { hostname: '0x200.local' }, localStorage: { getItem: k => null, setItem() {} } };
global.document = { getElementById: id => els[id], querySelector: () => null, querySelectorAll: () => [], addEventListener(ev, fn) { if (ev === 'click') docClicks.push(fn); } };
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
const live = { errors: [], ai_servers: [
    { kind: 'llama-server', label: 'llama-server', pid: 7689, start: 12345, service: { unit: 'llama.service', owner: 'user' }, managed_by: { label: 'Unsloth Studio', port: 8888 }, user: 'fr3on', own: true, age: 11520, vram: 3.3e10, model: 'Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf', port: 58997, ctx: 262144, vram_total: 3.42e10 },
    { kind: 'llama-server', label: 'llama-server', pid: 555, start: 555, service: null, managed_by: null, user: 'fr3on', own: true, age: 600, vram: 1e9, vram_total: 3.42e10, model: 'Other-7B-Q8_0.gguf', port: 8081, ctx: 4096 },
    { kind: 'vllm', label: 'vLLM', pid: 12, start: 99, service: null, user: '<b>x</b>', own: false, age: 45, vram: null, model: '<img src=x onerror=alert(3)>', port: 8000, ctx: null }], gpus: [{ vendor: 'amd', id: '0000:63:00.0', card: 'card1', pci: '0000:63:00.0', name: 'Radeon AI PRO R9700', util: 3, vram_used: 5e8, vram_total: 3.4e10, temp: 26, power: 9, power_cap: 300, fan: 889, fan_unit: 'rpm', freq: null, processes: [{ pid: 9, name: '<img src=x onerror=alert(1)>', vram: 1e6, service: { unit: 'x"><script>alert(2)</script>.service', owner: 'user' } },
        { pid: 7, name: 'gnome-shell', vram: 8e8, service: { unit: 'org.gnome.Shell@wayland.service', owner: 'user' } }, { pid: 8, name: 'python3', vram: 1e8, service: null }] }] };
global.cockpit = { spawn(args) {
    spawned.push(args);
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
    console.log('ai model name:', lv.includes('Qwen4-35B-A3B <span class="g-chip">'), '| quant chip:', lv.includes('>UD-Q4_K_M<'), '| files chip:', lv.includes('2 files'), '| uptime shown:', lv.includes('3 h 12 min'),
        '| hostile model escaped:', !/<img src=x onerror|<b>x<\/b>/.test(lv) && lv.includes('&lt;img src=x onerror=alert(3)&gt;'));
    if (!lv.includes('Qwen4-35B-A3B <span class="g-chip">') || !lv.includes('>UD-Q4_K_M<') || !lv.includes('2 files') || !lv.includes('3 h 12 min') || /<img src=x onerror|<b>x<\/b>/.test(lv)) process.exitCode = 1;
    const click = attrs => { const b = { getAttribute: k => attrs[k] };
        liveClicks.forEach(fn => fn({ target: { closest: sel => (sel.startsWith('button[data-act]') ? b : null) }, preventDefault() {} })); };
    const nAsk = (lv.match(/data-act="ask"/g) || []).length;
    console.log('stop buttons:', nAsk, '(2 expected: Stop and Force stop, own server only) | service link:', lv.includes('data-unit="llama.service"'));
    if (nAsk !== 2 || !lv.includes('data-unit="llama.service"')) process.exitCode = 1;
    const managedOk = lv.includes('Managed by Unsloth Studio') && lv.includes('href="http://0x200.local:8888/"') && lv.includes('Unload in Unsloth Studio');
    const managedRow = lv.slice(lv.indexOf('Qwen4-35B-A3B'), lv.indexOf('Other-7B'));
    const noStopOnManaged = !/data-act="ask"/.test(managedRow);
    console.log('managed server: link + note:', managedOk, '| no Stop buttons on it:', noStopOnManaged);
    if (!managedOk || !noStopOnManaged) process.exitCode = 1;
    click({ 'data-act': 'menu', 'data-pid': '7689' });
    const menuOpen = (els.live.innerHTML || '').includes('g-menu open');
    docClicks.forEach(fn => fn({ target: { closest: sel => (sel === '.g-kebab-wrap' ? {} : null) } }));   // a click inside the menu keeps it open
    const stillOpen = (els.live.innerHTML || '').includes('g-menu open');
    docClicks.forEach(fn => fn({ target: { closest: () => null } }));                                       // a click elsewhere closes it
    const closed = !(els.live.innerHTML || '').includes('g-menu open');
    console.log('menu opens:', menuOpen, '| stays open on inside click:', stillOpen, '| closes on outside click:', closed);
    if (!menuOpen || !stillOpen || !closed) process.exitCode = 1;
    click({ 'data-act': 'ask', 'data-pid': 'abc', 'data-start': '1', 'data-sig': 'TERM' });          // bad values are ignored
    if ((els.live.innerHTML || '').includes('g-confirm')) { console.log('bad pid was accepted'); process.exitCode = 1; }
    click({ 'data-act': 'ask', 'data-pid': '555', 'data-start': '555', 'data-sig': 'WEIRD' });    // unknown signal becomes TERM
    const askHtml = els.live.innerHTML || '';
    console.log('confirm shown:', askHtml.includes('g-confirm') && askHtml.includes('Stop llama-server (PID 555)?') && !askHtml.includes('Force stop llama-server'));
    if (!askHtml.includes('Stop llama-server (PID 555)?') || askHtml.includes('Force stop llama-server')) process.exitCode = 1;
    click({ 'data-act': 'cancel' });
    if ((els.live.innerHTML || '').includes('g-confirm')) { console.log('cancel left the question open'); process.exitCode = 1; }
    const before = spawned.length;
    click({ 'data-act': 'go' });                                                                      // nothing pending: must not send anything
    if (spawned.length !== before) { console.log('sent a signal without a question'); process.exitCode = 1; }
    click({ 'data-act': 'ask', 'data-pid': '555', 'data-start': '555', 'data-sig': 'KILL' });
    click({ 'data-act': 'go' });
    const stop = spawned.filter(a => a[0] === 'sh' && /kill -"\$sig"/.test(a[2])).pop() || [];
    console.log('stop command args:', JSON.stringify(stop.slice(3)));
    if (stop[4] !== '555' || stop[5] !== '555' || stop[6] !== 'KILL' || stop.length !== 7) process.exitCode = 1;
    console.log('live cards', ((els.live.innerHTML || '').match(/class="g-card"/g) || []).length);
    const first = Object.keys(clicks)[0];
    clicks[first]();   // open the first hour that has spikes
    const h2 = els.history.innerHTML;
    console.log('expanded: sub rows', (h2.match(/class="g-sub"/g) || []).length, '| fine grid lines', (h2.match(/class="fine"/g) || []).length,
        '| svg heights', [...new Set([...h2.matchAll(/height="(\d+)"/g)].map(m => m[1]))].join(','), '| NaN', /NaN|undefined/.test(h2));
    console.log((h2.match(/g-sub"><span[^]*?<\/div>/) || [''])[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));
    // second page load: only Unsloth Studio is running, no model held anywhere
    live.ai_servers = [{ kind: 'studio', label: 'Unsloth Studio', pid: 1859, start: 3, service: null, managed_by: null, user: 'fr3on', own: true, age: 8340, vram: 61440, vram_total: 3.4e10, model: null, port: 8888, ctx: null }];
    live.gpus[0].vram_used = 5e8;
    eval(fs.readFileSync(root + '/gpu/gpu.js', 'utf8'));
    setTimeout(() => {
        const e = els.live.innerHTML || '';
        const ok = e.includes('No model is loaded') && e.includes('of memory free') && e.includes('Unsloth Studio') &&
            e.includes('Open Unsloth Studio') && e.includes('href="http://0x200.local:8888/"') && !e.includes('<table');
        console.log('empty state (only Studio running):', ok, '|', (e.match(/GiB of memory free/) || ['no free-memory line'])[0]);
        if (!ok) process.exitCode = 1;
    }, 100);
}, 200);
