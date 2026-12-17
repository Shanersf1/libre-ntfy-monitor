import 'dotenv/config';
import express from 'express';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

delete process.env.VERBOSE;

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const lluVersion = VERSION_RE.test(process.env.LIBRE_LINK_UP_VERSION || '')
  ? process.env.LIBRE_LINK_UP_VERSION
  : '4.16.0';
process.env.LIBRE_LINK_UP_VERSION = lluVersion;

const { LibreLinkClient } = await import('libre-link-unofficial-api');
const seriesFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'series.json');

const REGIONS = Object.freeze({
  eu: 'https://api-eu.libreview.io',
  eu2: 'https://api-eu2.libreview.io',
  us: 'https://api-us.libreview.io',
  au: 'https://api-au.libreview.io',
  ca: 'https://api-ca.libreview.io',
});

const TOPIC_RE = /^[-_A-Za-z0-9]{1,64}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TRENDS = Object.freeze([
  'NotComputable',
  'SingleDown',
  'FortyFiveDown',
  'Flat',
  'FortyFiveUp',
  'SingleUp',
]);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', false);
app.use(express.json({ limit: '4kb', strict: true }));
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  });
  next();
});
app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), 'public'), {
  dotfiles: 'deny',
  index: 'index.html',
  redirect: false,
}));

const config = {
  email: '',
  password: '',
  region: 'eu',
  ntfyUrl: 'https://ntfy.sh',
  ntfyTopic: '',
  lluVersion,
  lowThreshold: 3.9,
  highThreshold: 10.0,
  signalLossMinutes: 15,
  pollIntervalSec: 120,
};

const state = {
  monitoring: false,
  lastReading: null,
  lastPollTime: null,
  lastError: null,
  readings: [],
};

let client = null;
let pollTimer = null;
let pollInFlight = false;
const ALARM_REPEAT_MS = 5 * 60 * 1000;
const lastAlarmAt = { low: 0, high: 0 };
const buckets = new Map();

function intEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

function ipv4(host) {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!parts) return null;
  const nums = parts.slice(1).map(Number);
  return nums.every((n) => n <= 255) ? nums : null;
}

function isPrivateOrLoopback(host) {
  if (host === 'localhost' || host === '::1') return true;
  const parts = ipv4(host);
  if (!parts) return false;
  const [a, b] = parts;
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

function isLinkLocal(host) {
  const parts = ipv4(host);
  return !!parts && parts[0] === 169 && parts[1] === 254;
}

function parseNtfyUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'metadata.google.internal' || host.endsWith('.metadata.google.internal') || isLinkLocal(host)) return null;
  const local = isPrivateOrLoopback(host);
  if (url.protocol === 'https:') return url.origin;
  if (url.protocol === 'http:' && local) return url.origin;
  return null;
}

function parseTopic(value, required) {
  if (value === undefined || value === null || value === '') return required ? undefined : '';
  if (typeof value !== 'string') return undefined;
  const topic = value.trim();
  if (!topic && !required) return '';
  return TOPIC_RE.test(topic) ? topic : undefined;
}

function parseEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim();
  if (email.length < 5 || email.length > 254 || !EMAIL_RE.test(email)) return null;
  return email;
}

function parsePassword(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 256 || value.includes('\0')) return null;
  return value;
}

function pickNumber(value, fallback, min, max, integer) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return undefined;
  if (integer && !Number.isInteger(n)) return undefined;
  return n;
}

function publicError(err, secret) {
  let msg = String(err?.message || 'Request failed')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (secret && secret.length >= 4) msg = msg.split(secret).join('[redacted]');
  return (msg || 'Request failed').slice(0, 240);
}

function allow(key, max, windowMs) {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || now - bucket.start >= windowMs) {
    bucket = { start: now, count: 0 };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  return bucket.count <= max;
}

function trendLabel(reading) {
  if (typeof reading?.trendType === 'string' && reading.trendType) return reading.trendType.slice(0, 32);
  const trend = TRENDS[reading?.trend];
  return trend || 'Unknown';
}

function toMmol(mgDl) {
  return Number((mgDl / 18.0156).toFixed(1));
}

function loadEnvConfig() {
  const region = (process.env.LLU_REGION || 'eu').trim().toLowerCase();
  config.region = Object.hasOwn(REGIONS, region) ? region : 'eu';
  config.ntfyUrl = parseNtfyUrl(process.env.NTFY_URL || 'https://ntfy.sh') || 'https://ntfy.sh';
  const topic = parseTopic(process.env.NTFY_TOPIC || '', false);
  config.ntfyTopic = topic === undefined ? '' : topic;
  const email = process.env.LLU_EMAIL?.trim() ? parseEmail(process.env.LLU_EMAIL) : '';
  const password = process.env.LLU_PASSWORD ? parsePassword(process.env.LLU_PASSWORD) : '';
  config.email = email || '';
  config.password = password || '';
  config.pollIntervalSec = intEnv('POLL_INTERVAL_SEC', 120, 120, 300);
  if (process.env.LLU_EMAIL?.trim() && !config.email) console.warn('LLU_EMAIL was ignored because it is not a valid email.');
  if (process.env.LLU_PASSWORD && !config.password) console.warn('LLU_PASSWORD was ignored because it is empty or too long.');
  if (process.env.NTFY_TOPIC && !config.ntfyTopic) console.warn('NTFY_TOPIC was ignored because it is not a valid ntfy topic.');
}

async function sendNtfy({ title, message, priority = 5, tags = ['rotating_light'] }) {
  if (!config.ntfyTopic) return false;
  const res = await fetch(config.ntfyUrl, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'libre-ntfy-monitor' },
    body: JSON.stringify({
      topic: config.ntfyTopic,
      title: String(title).slice(0, 120),
      message: String(message).slice(0, 280),
      priority,
      tags,
    }),
  });
  if (!res.ok) throw new Error(`ntfy publish failed: HTTP ${res.status}`);
  return true;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendAlarm(payload) {
  const first = await sendNtfy(payload);
  if (!first) return false;
  for (let i = 0; i < 2; i += 1) {
    await wait(1500);
    try { await sendNtfy(payload); } catch { break; }
  }
  return true;
}

function seriesFrom(list) {
  const map = new Map();
  let latest = null;
  for (const reading of list) {
    const mgDl = Number(reading?.value);
    const t = new Date(reading?.timestamp).getTime();
    if (!Number.isFinite(mgDl) || mgDl < 20 || mgDl > 600 || !Number.isFinite(t)) continue;
    const mmol = toMmol(mgDl);
    map.set(t, mmol);
    if (!latest || t >= latest.t) latest = { t, mmol, mgDl, trend: trendLabel(reading) };
  }
  const cutoff = Date.now() - 12 * 60 * 60 * 1000;
  const readings = [];
  for (const [t, v] of map) {
    if (t >= cutoff) readings.push({ t, v });
  }
  readings.sort((a, b) => a.t - b.t);
  return { readings, latest };
}

async function latestSeries() {
  try {
    const history = await client.history();
    if (Array.isArray(history) && history.length) return seriesFrom(history);
  } catch (err) {
    console.error('History fetch failed:', publicError(err, config.password));
  }
  return seriesFrom([await client.read()]);
}

async function pollOnce() {
  if (!client || pollInFlight) return;
  pollInFlight = true;
  state.lastPollTime = new Date().toISOString();
  try {
    const { readings, latest } = await latestSeries();
    if (!latest) {
      state.lastError = 'LibreLinkUp returned no glucose reading.';
      return;
    }
    const now = Date.now();
    const mmol = latest.mmol;
    const ageMinutes = Math.max(0, (now - latest.t) / 60000);
    const trend = latest.trend;
    state.readings = readings.length ? readings : [{ t: latest.t, v: mmol }];
    state.lastReading = {
      mmol,
      raw: latest.mgDl,
      trend,
      timestamp: new Date(latest.t).toISOString(),
      ageMinutes: Number(ageMinutes.toFixed(1)),
    };
    state.lastError = null;
    await saveSeries();
    console.log(`[${state.lastPollTime}] ${mmol} mmol/L | Trend: ${trend} | Age: ${state.lastReading.ageMinutes}m | Points: ${readings.length}`);

    const nextAlarm = mmol <= config.lowThreshold ? 'low' : mmol >= config.highThreshold ? 'high' : null;
    if (!nextAlarm) {
      lastAlarmAt.low = 0;
      lastAlarmAt.high = 0;
      return;
    }
    const other = nextAlarm === 'low' ? 'high' : 'low';
    lastAlarmAt[other] = 0;
    if (Date.now() - lastAlarmAt[nextAlarm] < ALARM_REPEAT_MS) return;

    const sent = await sendAlarm(nextAlarm === 'low' ? {
      title: `LOW GLUCOSE: ${mmol} mmol/L`,
      message: `Trend: ${trend}. Low threshold is ${config.lowThreshold} mmol/L.`,
      priority: 5,
      tags: ['rotating_light', 'exclamation'],
    } : {
      title: `HIGH GLUCOSE: ${mmol} mmol/L`,
      message: `Trend: ${trend}. High threshold is ${config.highThreshold} mmol/L.`,
      priority: 4,
      tags: ['chart_with_upwards_trend'],
    });
    if (sent) lastAlarmAt[nextAlarm] = Date.now();
  } catch (err) {
    state.lastError = publicError(err, config.password);
    console.error('Poll error:', state.lastError);
  } finally {
    pollInFlight = false;
  }
}

async function startMonitoring() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  state.monitoring = false;
  client = null;

  const next = new LibreLinkClient({ email: config.email, password: config.password });
  next.apiUrl = REGIONS[config.region];
  next.lluVersion = config.lluVersion;
  await next.login();
  client = next;
  lastAlarmAt.low = 0;
  lastAlarmAt.high = 0;
  state.monitoring = true;
  state.lastError = null;
  await pollOnce();
  pollTimer = setInterval(() => { pollOnce(); }, config.pollIntervalSec * 1000);
}

function statusPayload() {
  return {
    monitoring: state.monitoring,
    lastReading: state.lastReading,
    readings: state.readings,
    lastPollTime: state.lastPollTime,
    lastError: state.lastError,
    config: {
      email: config.email,
      region: config.region,
      ntfyUrl: config.ntfyUrl,
      ntfyTopic: config.ntfyTopic,
      lowThreshold: config.lowThreshold,
      highThreshold: config.highThreshold,
      signalLossMinutes: config.signalLossMinutes,
    },
  };
}

app.get('/api/status', (req, res) => {
  res.json(statusPayload());
});

app.post('/api/start', async (req, res) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ error: 'Invalid request.' });
  }
  const email = parseEmail(req.body.email);
  const password = req.body.password ? parsePassword(req.body.password) : config.password;
  if (!email || !password) {
    return res.status(400).json({ error: 'LibreLinkUp email and password are required.' });
  }
  const region = typeof req.body.region === 'string' ? req.body.region.trim().toLowerCase() : config.region;
  if (!Object.hasOwn(REGIONS, region)) return res.status(400).json({ error: 'Unknown region.' });
  const ntfyTopic = parseTopic(req.body.ntfyTopic ?? config.ntfyTopic, false);
  if (ntfyTopic === undefined) return res.status(400).json({ error: 'ntfy topic must be 1-64 letters, numbers, _ or -.' });
  const ntfyUrl = parseNtfyUrl(req.body.ntfyUrl || config.ntfyUrl);
  if (!ntfyUrl) return res.status(400).json({ error: 'ntfy URL must be https, or http on a local address.' });
  const lowThreshold = pickNumber(req.body.lowThreshold, config.lowThreshold, 1.5, 8, false);
  const highThreshold = pickNumber(req.body.highThreshold, config.highThreshold, 6, 25, false);
  const signalLossMinutes = pickNumber(req.body.signalLossMinutes, config.signalLossMinutes, 5, 240, true);
  if (lowThreshold === undefined || highThreshold === undefined || signalLossMinutes === undefined || lowThreshold >= highThreshold) {
    return res.status(400).json({ error: 'Thresholds are out of range. Low must be below high.' });
  }
  if (!allow(`start:${req.ip}`, 5, 15 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many start attempts. Wait and try again.' });
  }

  config.email = email;
  config.password = password;
  config.region = region;
  config.ntfyTopic = ntfyTopic;
  config.ntfyUrl = ntfyUrl;
  config.lowThreshold = Number(lowThreshold.toFixed(1));
  config.highThreshold = Number(highThreshold.toFixed(1));
  config.signalLossMinutes = signalLossMinutes;

  try {
    await startMonitoring();
    res.json({ ok: true });
  } catch (err) {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    client = null;
    state.monitoring = false;
    state.lastError = publicError(err, config.password);
    console.error('Start failed:', state.lastError);
    res.status(500).json({ error: 'Login failed. Check the email, password, and region.' });
  }
});

app.post('/api/stop', (req, res) => {
  if (!allow(`stop:${req.ip}`, 30, 60 * 1000)) {
    return res.status(429).json({ error: 'Too many requests.' });
  }
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  lastAlarmAt.low = 0;
  lastAlarmAt.high = 0;
  state.monitoring = false;
  res.json({ ok: true });
});

app.post('/api/test-alarm', async (req, res) => {
  if (!allow(`test:${req.ip}`, 6, 5 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many test alarms. Wait and try again.' });
  }
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const topic = parseTopic(body.ntfyTopic || config.ntfyTopic, true);
  if (!topic) return res.status(400).json({ error: 'Enter an ntfy topic first.' });
  const kind = body.kind === 'high' ? 'high' : 'low';
  const previous = config.ntfyTopic;
  config.ntfyTopic = topic;
  try {
    await sendAlarm(kind === 'low' ? {
      title: 'TEST LOW ALARM',
      message: 'This is the Max priority channel. Set its sound in the ntfy topic settings.',
      priority: 5,
      tags: ['rotating_light'],
    } : {
      title: 'TEST HIGH ALARM',
      message: 'This is the High priority channel. Set its sound in the ntfy topic settings.',
      priority: 4,
      tags: ['chart_with_upwards_trend'],
    });
    res.json({ ok: true });
  } catch (err) {
    config.ntfyTopic = previous;
    res.status(500).json({ error: publicError(err) });
  }
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
  if (err?.status === 413 || err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large.' });
  res.status(500).json({ error: 'Request failed.' });
});

async function loadSeries() {
  try {
    const saved = JSON.parse(await readFile(seriesFile, 'utf8'));
    const readings = Array.isArray(saved?.readings) ? saved.readings : [];
    state.readings = readings.filter((point) => Number.isFinite(point?.t) && Number.isFinite(point?.v)).slice(-1440);
    const last = state.readings.at(-1);
    if (!last) return;
    state.lastReading = {
      mmol: last.v,
      raw: null,
      trend: typeof saved.trend === 'string' ? saved.trend.slice(0, 32) : 'Unknown',
      timestamp: new Date(last.t).toISOString(),
      ageMinutes: Number((Math.max(0, Date.now() - last.t) / 60000).toFixed(1)),
    };
  } catch (err) {
    if (err?.code !== 'ENOENT') console.error('Could not read saved readings');
  }
}

async function saveSeries() {
  try {
    await mkdir(path.dirname(seriesFile), { recursive: true });
    const tmp = `${seriesFile}.tmp`;
    await writeFile(tmp, JSON.stringify({ trend: state.lastReading?.trend || 'Unknown', readings: state.readings }));
    await rename(tmp, seriesFile);
  } catch (err) {
    console.error('Could not save readings');
  }
}

loadEnvConfig();
await loadSeries();

const PORT = intEnv('PORT', 3000, 1, 65535);
const HOST = process.env.HOST?.trim() || '127.0.0.1';
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

app.listen(PORT, HOST, async () => {
  console.log(`Libre ntfy monitor running on http://${HOST === '::1' ? '[::1]' : HOST}:${PORT}`);
  if (!LOOPBACK.has(HOST)) console.warn('HOST is not loopback. This dashboard can submit your LibreLinkUp password.');
  if (config.email && config.password) {
    try {
      await startMonitoring();
    } catch (err) {
      state.monitoring = false;
      client = null;
      state.lastError = publicError(err, config.password);
      console.error('Auto-start failed:', state.lastError);
    }
  }
});
