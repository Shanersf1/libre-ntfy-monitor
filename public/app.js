const $ = (id) => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';

const ALARM_REPEAT_MS = 5 * 60 * 1000;
let audioCtx = null;
let primed = false;
const alarmPlayedAt = { low: 0, high: 0 };

function show(error, notice) {
  $('errorBox').textContent = error || '';
  $('notice').textContent = notice || '';
}

function unlockAudio() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  audioCtx = audioCtx || new Ctx();
  if (audioCtx.state === 'suspended') audioCtx.resume();
}

function tone(freq, when, duration, type) {
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, when);
  gain.gain.exponentialRampToValueAtTime(0.18, when + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, when + duration);
  osc.connect(gain);
  gain.connect(audioCtx.destination);
  osc.start(when);
  osc.stop(when + duration + 0.02);
}

function playAlarm(kind) {
  if (!audioCtx || audioCtx.state !== 'running') return;
  const now = audioCtx.currentTime;
  if (kind === 'low') {
    for (let i = 0; i < 8; i += 1) tone(i % 2 ? 660 : 880, now + i * 0.55, 0.32, 'square');
    return;
  }
  for (let i = 0; i < 5; i += 1) {
    tone(494, now + i * 1.05, 0.42, 'sine');
    tone(370, now + i * 1.05 + 0.46, 0.42, 'sine');
  }
}

function noteAlarm(mmol, low, high) {
  const next = mmol <= low ? 'low' : mmol >= high ? 'high' : null;
  if (!primed) {
    primed = true;
    if (next) alarmPlayedAt[next] = Date.now();
    return;
  }
  if (!next) {
    alarmPlayedAt.low = 0;
    alarmPlayedAt.high = 0;
    return;
  }
  alarmPlayedAt[next === 'low' ? 'high' : 'low'] = 0;
  if (Date.now() - alarmPlayedAt[next] < ALARM_REPEAT_MS) return;
  playAlarm(next);
  alarmPlayedAt[next] = Date.now();
}

function svgEl(name, attrs) {
  const node = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

function drawChart(readings, low, high) {
  const svg = $('chart');
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  const width = 320;
  const height = 168;
  const left = 32;
  const top = 12;
  const plotW = width - left - 8;
  const plotH = height - top - 22;
  const values = [];
  for (const point of readings) {
    if (Number.isFinite(point?.v) && Number.isFinite(point?.t)) values.push(point);
  }
  let min = low;
  let max = high;
  for (const point of values) {
    if (point.v < min) min = point.v;
    if (point.v > max) max = point.v;
  }
  min = Math.floor((min - 0.6) * 2) / 2;
  max = Math.ceil((max + 0.6) * 2) / 2;
  if (max - min < 4) {
    const mid = (max + min) / 2;
    min = mid - 2;
    max = mid + 2;
  }
  const y = (value) => top + ((max - value) / (max - min)) * plotH;
  const x = (index) => values.length < 2 ? left + plotW / 2 : left + (index / (values.length - 1)) * plotW;
  const yLow = y(low);
  const yHigh = y(high);
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('aria-label', values.length
    ? `Glucose graph, latest ${values[values.length - 1].v.toFixed(1)} millimoles per litre`
    : 'Glucose graph waiting for readings');
  svg.append(
    svgEl('rect', { x: left, y: top, width: plotW, height: Math.max(0, yHigh - top), fill: '#78350f', opacity: '0.45' }),
    svgEl('rect', { x: left, y: yHigh, width: plotW, height: Math.max(0, yLow - yHigh), fill: '#14532d', opacity: '0.35' }),
    svgEl('rect', { x: left, y: yLow, width: plotW, height: Math.max(0, top + plotH - yLow), fill: '#7f1d1d', opacity: '0.4' }),
  );
  if (values.length) {
    let points = '';
    for (let i = 0; i < values.length; i += 1) {
      points += `${i ? ' ' : ''}${x(i).toFixed(1)},${y(values[i].v).toFixed(1)}`;
    }
    svg.append(svgEl('polyline', {
      points,
      fill: 'none',
      stroke: '#f8fafc',
      'stroke-width': '3',
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
    }));
    for (let i = 0; i < values.length; i += 1) {
      const point = values[i];
      const color = point.v <= low ? '#f87171' : point.v >= high ? '#fbbf24' : '#4ade80';
      const lastPoint = i === values.length - 1;
      svg.append(svgEl('circle', {
        cx: x(i).toFixed(1),
        cy: y(point.v).toFixed(1),
        r: lastPoint ? '4.5' : '2.2',
        fill: color,
        stroke: '#0f172a',
        'stroke-width': '1',
      }));
    }
    const fmt = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const start = svgEl('text', { x: left, y: height - 6, fill: '#94a3b8', 'font-size': '10' });
    start.textContent = fmt(values[0].t);
    const end = svgEl('text', { x: left + plotW, y: height - 6, fill: '#94a3b8', 'font-size': '10', 'text-anchor': 'end' });
    end.textContent = fmt(values[values.length - 1].t);
    svg.append(start, end);
  }
  const lowLabel = svgEl('text', { x: 2, y: Math.min(height - 24, yLow + 4), fill: '#f87171', 'font-size': '10' });
  lowLabel.textContent = Number(low).toFixed(1);
  const highLabel = svgEl('text', { x: 2, y: Math.max(12, yHigh), fill: '#fbbf24', 'font-size': '10' });
  highLabel.textContent = Number(high).toFixed(1);
  svg.append(lowLabel, highLabel);
  $('chartEmpty').hidden = values.length > 0;
}

async function loadStatus() {
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    $('statusLabel').textContent = data.monitoring ? 'Monitoring active' : 'Stopped';
    if (data.lastError) show(data.lastError, '');
    const low = Number(data.config?.lowThreshold ?? $('lowThreshold').value);
    const high = Number(data.config?.highThreshold ?? $('highThreshold').value);
    let readings = Array.isArray(data.readings) ? data.readings : [];
    if (!readings.length && data.lastReading && Number.isFinite(data.lastReading.mmol)) {
      const t = Date.parse(data.lastReading.timestamp);
      if (Number.isFinite(t)) readings = [{ t, v: data.lastReading.mmol }];
    }
    drawChart(readings, low, high);

    if (data.lastReading && Number.isFinite(data.lastReading.mmol)) {
      const mmol = data.lastReading.mmol;
      $('mmol').textContent = mmol.toFixed(1);
      $('readingVal').className = 'reading ' + (mmol <= low ? 'low' : mmol >= high ? 'high' : 'ok');
      const age = Number(data.lastReading.ageMinutes);
      $('readingMeta').textContent = `Trend: ${data.lastReading.trend} | Age: ${Number.isFinite(age) ? age : '--'} min ago`;
      noteAlarm(mmol, low, high);
    } else {
      $('mmol').textContent = '--.-';
      $('readingVal').className = 'reading';
      $('readingMeta').textContent = 'Waiting for reading...';
    }

    const typing = document.activeElement?.matches?.('input, select');
    if (!typing && data.config) {
      if (data.config.email) $('email').value = data.config.email;
      if (data.config.ntfyTopic) $('ntfyTopic').value = data.config.ntfyTopic;
      if ([...$('region').options].some((opt) => opt.value === data.config.region)) {
        $('region').value = data.config.region;
      }
      $('lowThreshold').value = data.config.lowThreshold;
      $('highThreshold').value = data.config.highThreshold;
      $('signalLossMinutes').value = data.config.signalLossMinutes;
    }
  } catch {
    show('Cannot reach the monitor.', '');
  }
}

async function post(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  });
  let out = {};
  try { out = await res.json(); } catch { out = {}; }
  return { res, out };
}

async function start() {
  unlockAudio();
  const btn = $('startBtn');
  btn.disabled = true;
  try {
    const { res, out } = await post('/api/start', {
      email: $('email').value,
      password: $('password').value,
      region: $('region').value,
      ntfyTopic: $('ntfyTopic').value,
      lowThreshold: $('lowThreshold').value,
      highThreshold: $('highThreshold').value,
      signalLossMinutes: $('signalLossMinutes').value,
    });
    if (!res.ok) show(out.error || 'Could not start monitoring.', '');
    else {
      $('password').value = '';
      show('', 'Monitoring started. Readings refresh every 2 minutes.');
    }
    await loadStatus();
  } catch {
    show('Cannot reach the monitor.', '');
  } finally {
    btn.disabled = false;
  }
}

async function testAlarm(kind, button) {
  unlockAudio();
  playAlarm(kind);
  button.disabled = true;
  try {
    const { res, out } = await post('/api/test-alarm', {
      ntfyTopic: $('ntfyTopic').value,
      kind,
    });
    if (!res.ok) show(out.error || 'Test alarm failed.', '');
    else show('', kind === 'low' ? 'Low alarm sent on the Max channel.' : 'High alarm sent on the High channel.');
  } catch {
    show('Cannot reach the monitor.', '');
  } finally {
    button.disabled = false;
  }
}

async function stop() {
  try {
    const { res, out } = await post('/api/stop');
    if (!res.ok) show(out.error || 'Could not stop monitoring.', '');
    else show('', 'Monitoring stopped.');
    await loadStatus();
  } catch {
    show('Cannot reach the monitor.', '');
  }
}

$('startBtn').addEventListener('click', start);
$('testLowBtn').addEventListener('click', () => testAlarm('low', $('testLowBtn')));
$('testHighBtn').addEventListener('click', () => testAlarm('high', $('testHighBtn')));
$('stopBtn').addEventListener('click', stop);
drawChart([], 3.9, 10);
loadStatus();
setInterval(loadStatus, 10000);
