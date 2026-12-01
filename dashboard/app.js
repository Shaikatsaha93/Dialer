// Dialer Dispatch: live map and rider management for delivery companies.
// Same Firebase project as the app. Who may see what is enforced by firestore.rules and
// database.rules.json, not by this page:
//  - the main admin (ADMIN_EMAIL) creates companies and sees everything,
//  - a company admin (companies/{code}.adminUids) sees and manages only that company's riders.
import { initializeApp, deleteApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut,
  sendPasswordResetEmail, createUserWithEmailAndPassword, connectAuthEmulator
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  getFirestore, collection, doc, query, where, onSnapshot, getDoc, setDoc, updateDoc,
  deleteDoc, deleteField, arrayUnion, Timestamp, serverTimestamp, connectFirestoreEmulator,
  getDocs, writeBatch
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
import {
  getDatabase, ref, onValue, off, set, remove, get, query as dbQuery, orderByKey, endAt
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';

const firebaseConfig = {
  apiKey: 'AIzaSyD2dyTMFtr-0aKqo_4VnVbuOnVjk4deAvY',
  authDomain: 'fir-7eb9d.firebaseapp.com',
  projectId: 'fir-7eb9d',
  databaseURL: 'https://fir-7eb9d.firebaseio.com'
};
const ADMIN_EMAIL = 'shaikatsaha93@gmail.com';
const DAY = 24 * 60 * 60 * 1000;
/** A position older than this is shown orange: the phone stopped sending (no network, app killed) */
const STALE_MS = 5 * 60 * 1000;
/** Routes are kept this many days; older days are deleted when a rider's route is opened */
const KEEP_DAYS = 30;
const FAR_FUTURE = new Date('2099-12-31T00:00:00Z');

// Local testing against the Firebase emulators: http://localhost:…/?emulator
const EMULATOR = ['localhost', '127.0.0.1'].includes(location.hostname) && new URLSearchParams(location.search).has('emulator');
if (EMULATOR) {
  firebaseConfig.projectId = 'demo-dialer';
  firebaseConfig.databaseURL = 'http://127.0.0.1:9005?ns=demo-dialer-default-rtdb';
}

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const fs = getFirestore(app);
const db = getDatabase(app);
if (EMULATOR) {
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  connectFirestoreEmulator(fs, '127.0.0.1', 8085);
}

const $ = (id) => document.getElementById(id);
const state = {
  user: null,
  isAdmin: false,
  companies: new Map(),     // code -> data
  company: null,            // selected code
  live: {},                 // uid -> live position
  riders: new Map(),        // uid -> devices record
  selectedRider: null,
  unsub: [],                // listeners of the selected company
  unsubCompanies: null
};

// ---------- helpers ----------

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) e.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}

function ago(ms) {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}

function dateText(ms) {
  if (!ms) return '';
  if (ms >= FAR_FUTURE.getTime() - DAY) return 'no limit';
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function dayKey(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function initials(name) {
  return (name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
}

function liveClass(p) {
  if (!p || !p.onDuty) return 'off';
  return Date.now() - (p.ts || 0) > STALE_MS ? 'stale' : 'live';
}

function showBanner(text) {
  $('banner').textContent = text || '';
  $('banner').classList.toggle('hidden', !text);
}

function toMillis(ts) {
  return ts && typeof ts.toMillis === 'function' ? ts.toMillis() : null;
}

function riderStatus(r) {
  const exp = toMillis(r.expiresAt);
  if (r.approved && exp && exp < Date.now()) return 'expired';
  if (r.approved) return 'active';
  return r.approvedAt ? 'blocked' : 'pending';
}

// ---------- sign-in ----------

onAuthStateChanged(auth, async (user) => {
  stopCompany();
  // Another account may see other companies: choose again
  state.company = null;
  state.companies = new Map();
  if (state.unsubCompanies) { state.unsubCompanies(); state.unsubCompanies = null; }
  state.user = user;
  // Riders sign in anonymously in the app; only email/password accounts use the dashboard
  if (!user || user.isAnonymous) {
    $('app').classList.add('hidden');
    $('login').classList.remove('hidden');
    return;
  }
  state.isAdmin = user.email?.toLowerCase() === ADMIN_EMAIL &&
    user.providerData.some((p) => p.providerId === 'password');
  $('user-email').textContent = user.email || '';
  document.querySelectorAll('.super-only').forEach((e) => e.classList.toggle('hidden', !state.isAdmin));
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  watchCompanies();
});

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').textContent = '';
  try {
    await signInWithEmailAndPassword(auth, $('login-email').value.trim(), $('login-password').value);
  } catch (err) {
    $('login-error').textContent = err.code === 'auth/invalid-credential' ? 'Wrong email or password' : err.message;
  }
});

$('forgot').addEventListener('click', async () => {
  const email = $('login-email').value.trim();
  if (!email) { $('login-error').textContent = 'Enter your email first'; return; }
  try {
    await sendPasswordResetEmail(auth, email);
    $('login-error').textContent = 'A password reset email has been sent.';
  } catch (err) {
    $('login-error').textContent = err.message;
  }
});

$('sign-out').addEventListener('click', () => signOut(auth));

// ---------- companies ----------

function watchCompanies() {
  const q = state.isAdmin
    ? collection(fs, 'companies')
    : query(collection(fs, 'companies'), where('adminUids', 'array-contains', state.user.uid));
  state.unsubCompanies = onSnapshot(q, (snap) => {
    const all = snap.docs.map((d) => [d.id, d.data()]);
    // A company admin only works with companies that are not blocked; with none left
    // (blocked or deleted by the main admin) they are signed out, also while signed in
    const usable = state.isAdmin ? all : all.filter(([, c]) => !c.blocked);
    if (!state.isAdmin && !usable.length) {
      $('login-error').textContent = all.length
        ? 'Your company has been blocked by the admin. Contact the admin.'
        : 'This account is not the admin of any company.';
      signOut(auth);
      return;
    }
    state.companies = new Map(usable);
    renderCompanySelect();
    if (state.isAdmin) renderCompanies();
    if (!state.companies.size) {
      showBanner(state.isAdmin ? 'No companies yet: create one in the Companies tab.' : 'This account is not the admin of any company.');
      if (state.isAdmin) switchTab('companies');
    }
  }, (err) => showBanner('Cannot load companies: ' + err.message));
}

function renderCompanySelect() {
  const select = $('company-select');
  const saved = localStorageGet('company');
  select.replaceChildren(...[...state.companies.entries()]
    .sort((a, b) => (a[1].name || a[0]).localeCompare(b[1].name || b[0]))
    .map(([code, c]) => el('option', { value: code }, `${c.name || code} (${code})`)));
  select.classList.toggle('hidden', state.companies.size === 0);
  const pick = state.companies.has(state.company) ? state.company
    : state.companies.has(saved) ? saved
    : state.companies.keys().next().value;
  if (pick) {
    select.value = pick;
    if (pick !== state.company) selectCompany(pick);
  } else {
    stopCompany();
  }
  const c = state.companies.get(pick);
  const exp = c && toMillis(c.expiresAt);
  showBanner(c?.blocked ? `${c.name || pick} is blocked by the admin: its riders cannot use the app.`
    : exp && exp < Date.now() ? `The subscription of ${c.name || pick} has ended: its riders cannot use the app. Contact the admin to renew.` : '');
}

$('company-select').addEventListener('change', (e) => selectCompany(e.target.value));

function selectCompany(code) {
  stopCompany();
  state.company = code;
  localStorageSet('company', code);
  $('company-code').textContent = code;
  // A blocked company's own admins have no access to its data (the banner says why)
  if (!state.isAdmin && state.companies.get(code)?.blocked) { renderRiders(); renderMap(); return; }
  // Live positions
  const liveRef = ref(db, `live/${code}`);
  onValue(liveRef, (snap) => {
    state.live = snap.val() || {};
    renderMap();
  }, (err) => showBanner('Cannot load live positions: ' + err.message));
  state.unsub.push(() => off(liveRef));
  // Rider records
  const q = query(collection(fs, 'devices'), where('companyId', '==', code));
  state.unsub.push(onSnapshot(q, (snap) => {
    state.riders = new Map(snap.docs.map((d) => [d.id, d.data()]));
    renderRiders();
    renderMap();
    if (watchedCallKey) watchCalls();
  }, (err) => showBanner('Cannot load riders: ' + err.message)));
  watchCompanySettings(code);
  firstFit = true;
  if (!$('tab-calls').classList.contains('hidden')) watchCalls();
}

function stopCompany() {
  state.unsub.forEach((u) => u());
  state.unsub = [];
  state.live = {};
  state.riders = new Map();
  state.selectedRider = null;
  stopCalls();
  clearRoute();
  if (map) { markers.forEach((m) => m.remove()); markers.clear(); }
}

function localStorageGet(k) { try { return localStorage.getItem('dispatch.' + k); } catch { return null; } }
function localStorageSet(k, v) { try { localStorage.setItem('dispatch.' + k, v); } catch { /* private mode */ } }

// ---------- tabs ----------

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tab-page').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${name}`));
  if (name === 'map' && map) setTimeout(() => map.invalidateSize(), 0);
  if (name === 'calls') watchCalls();
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

// ---------- map ----------

let map = null;
const markers = new Map();
let firstFit = true;
let routeRef = null;

function ensureMap() {
  if (map) return;
  map = L.map('map', { zoomControl: true }).setView([23.8103, 90.4125], 12); // Dhaka
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(map);
}

function riderName(uid, p) {
  return state.riders.get(uid)?.name || p?.name || 'Rider';
}

function popupContent(uid, p) {
  const r = state.riders.get(uid);
  const phone = r?.phone || p.phone || '';
  const speed = typeof p.speed === 'number' ? `${Math.round(p.speed * 3.6)} km/h` : null;
  const battery = typeof p.battery === 'number' ? `${p.battery}%${p.charging ? ' (charging)' : ''}` : null;
  return el('div', {},
    el('b', {}, riderName(uid, p)),
    el('div', {}, p.onDuty ? 'On duty' : 'Off duty', ' · updated ', ago(p.ts)),
    phone ? el('div', {}, el('a', { href: `tel:${phone}` }, phone)) : null,
    speed ? el('div', {}, 'Speed: ', speed) : null,
    battery ? el('div', {}, 'Battery: ', battery) : null,
    typeof p.accuracy === 'number' ? el('div', { class: 'muted' }, `Accuracy ±${Math.round(p.accuracy)} m`) : null,
    el('button', { class: 'link', onclick: () => selectRider(uid) }, "Show route")
  );
}

/** [cls] is live / stale / off; also kept as the icon's className to see when it changes */
function markerIcon(cls) {
  return L.divIcon({
    className: cls,
    html: `<div class="rider-marker ${cls}"></div>`,
    iconSize: [30, 30],
    iconAnchor: [15, 15]
  });
}

function renderMap() {
  ensureMap();
  const onlyDuty = $('only-duty').checked;
  const search = $('rider-search').value.trim().toLowerCase();
  const seen = new Set();
  const entries = Object.entries(state.live)
    .filter(([uid, p]) => typeof p?.lat === 'number' && typeof p?.lng === 'number')
    // A rider removed from the company no longer appears (its record is gone)
    .filter(([uid]) => state.riders.size === 0 || state.riders.has(uid));

  for (const [uid, p] of entries) {
    if (onlyDuty && !p.onDuty) continue;
    seen.add(uid);
    let m = markers.get(uid);
    if (!m) {
      m = L.marker([p.lat, p.lng]).addTo(map);
      // Bound once and built from the latest data, so a refresh does not close an open popup.
      // Text only (DOM nodes, never HTML strings): names are typed by riders.
      m.bindPopup(() => popupContent(uid, state.live[uid] || p));
      m.bindTooltip(el('span'), { direction: 'top', offset: [0, -14] });
      markers.set(uid, m);
    }
    m.setLatLng([p.lat, p.lng]);
    const cls = liveClass(p);
    if (m.options.icon?.options?.className !== cls) m.setIcon(markerIcon(cls));
    m.getElement()?.querySelector('.rider-marker')?.replaceChildren(document.createTextNode(initials(riderName(uid, p))));
    m.setTooltipContent(el('span', {}, riderName(uid, p)));
  }
  for (const [uid, m] of markers) {
    if (!seen.has(uid)) { m.remove(); markers.delete(uid); }
  }
  if (firstFit && seen.size) {
    firstFit = false;
    const bounds = L.latLngBounds([...seen].map((uid) => [state.live[uid].lat, state.live[uid].lng]));
    map.fitBounds(bounds.pad(0.3), { maxZoom: 15 });
  }
  renderList(entries.filter(([uid, p]) => (!onlyDuty || p.onDuty) &&
    (!search || riderName(uid, p).toLowerCase().includes(search) || (state.riders.get(uid)?.phone || '').includes(search))));
}

function renderList(entries) {
  const list = $('rider-list');
  const sorted = [...entries].sort((a, b) => {
    const order = { live: 0, stale: 1, off: 2 };
    return order[liveClass(a[1])] - order[liveClass(b[1])] || riderName(a[0], a[1]).localeCompare(riderName(b[0], b[1]));
  });
  if (!sorted.length) {
    list.replaceChildren(el('li', { class: 'muted' }, $('only-duty').checked ? 'No rider on duty right now.' : 'No rider has shared a location yet.'));
    return;
  }
  list.replaceChildren(...sorted.map(([uid, p]) => {
    const battery = typeof p.battery === 'number' ? ` · 🔋${p.battery}%` : '';
    return el('li', { class: uid === state.selectedRider ? 'selected' : '', onclick: () => selectRider(uid) },
      el('span', { class: `dot ${liveClass(p)}` }),
      el('div', {},
        el('div', { class: 'name' }, riderName(uid, p)),
        el('div', { class: 'meta' }, `${p.onDuty ? 'On duty' : 'Off duty'} · ${ago(p.ts)}${battery}`)
      )
    );
  }));
}

$('only-duty').addEventListener('change', renderMap);
$('rider-search').addEventListener('input', renderMap);
// Keeps "updated … ago" and the stale colours current
setInterval(() => { if (state.company) renderMap(); }, 15000);

function selectRider(uid) {
  state.selectedRider = uid;
  const p = state.live[uid];
  if (p) map.setView([p.lat, p.lng], Math.max(map.getZoom(), 15));
  markers.get(uid)?.openPopup();
  $('route-box').classList.remove('hidden');
  $('route-title').textContent = riderName(uid, p);
  $('report-msg').textContent = '';
  if (!$('route-day').value) $('route-day').value = dayKey(new Date());
  showRoute();
  pruneOldDays(uid);
  renderMap();
}

// ---------- route: where a rider was, when ----------

/** A stop: the rider stayed within STOP_RADIUS_M for at least STOP_MIN_MS */
const STOP_RADIUS_M = 100;
const STOP_MIN_MS = 5 * 60 * 1000;
/**
 * The phone adds a route point at least every 5 minutes while on duty, so a longer silence means
 * it was off duty, switched off or without signal. Such a stretch is drawn dashed.
 */
const GAP_MS = 15 * 60 * 1000;
/** GPS glitches report impossible speeds; they are left out of the top speed */
const MAX_REAL_SPEED_KMH = 200;

let routeLayer = null;
let routeDots = null;
let playhead = null;
let route = null;          // { points, stops, gaps, km, topSpeed } of the shown day
let followEnd = true;      // the slider stays on the newest point while today's route grows

function timeText(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function durationText(ms) {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
}

function kmh(pt) {
  return typeof pt.speed === 'number' ? Math.round(pt.speed * 3.6) : null;
}

function metres(a, b) {
  return L.latLng(a.lat, a.lng).distanceTo(L.latLng(b.lat, b.lng));
}

function trackPoints(val) {
  return Object.values(val || {})
    .filter((pt) => typeof pt.lat === 'number' && typeof pt.lng === 'number' && typeof pt.t === 'number')
    .sort((a, b) => a.t - b.t);
}

/** Stops (stayed within STOP_RADIUS_M for STOP_MIN_MS or longer) and gaps (no point for GAP_MS) */
function analyseRoute(points) {
  const stops = [];
  for (let i = 0; i < points.length;) {
    let j = i;
    while (j + 1 < points.length && metres(points[i], points[j + 1]) <= STOP_RADIUS_M) j++;
    if (points[j].t - points[i].t >= STOP_MIN_MS) {
      const slice = points.slice(i, j + 1);
      stops.push({
        first: i, last: j, from: points[i].t, to: points[j].t,
        lat: slice.reduce((s, pt) => s + pt.lat, 0) / slice.length,
        lng: slice.reduce((s, pt) => s + pt.lng, 0) / slice.length
      });
      i = j + 1;
    } else {
      i++;
    }
  }
  const gaps = [];
  let km = 0;
  let topSpeed = 0;
  for (let i = 0; i < points.length; i++) {
    const v = kmh(points[i]);
    if (v !== null && v <= MAX_REAL_SPEED_KMH) topSpeed = Math.max(topSpeed, v);
    if (i === 0) continue;
    km += metres(points[i - 1], points[i]) / 1000;
    if (points[i].t - points[i - 1].t >= GAP_MS) gaps.push({ after: i - 1, from: points[i - 1].t, to: points[i].t });
  }
  return { points, stops, gaps, km, topSpeed };
}

function showRoute() {
  clearRoute(false);
  const uid = state.selectedRider;
  const day = $('route-day').value;
  if (!uid || !day) return;
  followEnd = true;
  $('route-info').textContent = 'Loading…';
  watchRouteCalls(uid, day);
  routeRef = ref(db, `tracks/${state.company}/${uid}/${day}`);
  onValue(routeRef, (snap) => {
    const keepIndex = followEnd || !route ? null : +$('route-slider').value;
    route = analyseRoute(trackPoints(snap.val()));
    drawRoute(keepIndex);
  }, (err) => { $('route-info').textContent = 'Cannot load the route: ' + err.message; });
}

function drawRoute(keepIndex) {
  ensureMap();
  if (!routeLayer) routeLayer = L.layerGroup().addTo(map);
  if (!routeDots) routeDots = L.canvas({ padding: 0.5 });
  routeLayer.clearLayers();
  playhead = null;
  const { points, stops, gaps } = route;
  const empty = points.length === 0;
  $('route-info').textContent = empty ? 'No route on this day.' : '';
  $('route-summary').classList.toggle('hidden', empty);
  $('route-player').classList.toggle('hidden', empty);
  $('route-stops-wrap').classList.toggle('hidden', stops.length === 0);
  if (empty) { $('route-stops').replaceChildren(); return; }

  // The line, broken where the phone sent nothing for a while (dashed: not the real path)
  const gapAfter = new Set(gaps.map((g) => g.after));
  let run = [points[0]];
  const flush = () => {
    if (run.length > 1) L.polyline(run.map((pt) => [pt.lat, pt.lng]), { color: '#007aff', weight: 4, opacity: 0.8 }).addTo(routeLayer);
  };
  for (let i = 1; i < points.length; i++) {
    if (gapAfter.has(i - 1)) {
      flush();
      L.polyline([[points[i - 1].lat, points[i - 1].lng], [points[i].lat, points[i].lng]],
        { color: '#9ca3af', weight: 3, dashArray: '6 8' }).addTo(routeLayer);
      run = [];
    }
    run.push(points[i]);
  }
  flush();

  // Every point: hover for its time, click to move the time slider there
  points.forEach((pt, i) => {
    L.circleMarker([pt.lat, pt.lng], { renderer: routeDots, radius: 3, color: '#007aff', weight: 1, fillColor: '#fff', fillOpacity: 1 })
      .bindTooltip(() => pointText(pt), { direction: 'top' })
      .on('click', () => { followEnd = i === points.length - 1; setPlayhead(i, false); })
      .addTo(routeLayer);
  });

  // Start, end and numbered stops
  const pin = (pt, cls, label, tip) => L.marker([pt.lat, pt.lng], {
    icon: L.divIcon({ className: '', html: `<div class="route-pin ${cls}">${label}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }),
    zIndexOffset: 500
  }).bindTooltip(el('span', {}, tip), { direction: 'top' }).addTo(routeLayer);
  pin(points[0], 'start', 'S', `Start · ${timeText(points[0].t)}`);
  if (points.length > 1) pin(points[points.length - 1], 'end', 'E', `Last point · ${timeText(points[points.length - 1].t)}`);
  stops.forEach((s, n) => pin(s, 'stop', n + 1, `Stop ${n + 1} · ${timeText(s.from)}–${timeText(s.to)} (${durationText(s.to - s.from)})`)
    .on('click', () => focusStop(n)));

  renderSummary();
  renderStops();
  $('route-slider').max = String(points.length - 1);
  setPlayhead(keepIndex === null ? points.length - 1 : Math.min(keepIndex, points.length - 1), false);
}

function pointText(pt) {
  const v = kmh(pt);
  return `${timeText(pt.t)}${v !== null ? ` · ${v} km/h` : ''}`;
}

function renderSummary() {
  const { points, stops, gaps, km, topSpeed } = route;
  const first = points[0].t;
  const last = points[points.length - 1].t;
  const stopped = stops.reduce((s, x) => s + (x.to - x.from), 0);
  const silent = gaps.reduce((s, g) => s + (g.to - g.from), 0);
  const stat = (value, label) => el('div', { class: 'stat' }, el('b', {}, value), el('span', {}, label));
  const stats = [
    stat(`${km.toFixed(1)} km`, 'distance'),
    stat(`${timeText(first)}–${timeText(last)}`, durationText(last - first)),
    stat(String(stops.length), `${stops.length === 1 ? 'stop' : 'stops'} · ${durationText(stopped)}`),
    stat(topSpeed ? `${topSpeed} km/h` : '–', 'top speed')
  ];
  if (silent) stats.push(stat(durationText(silent), 'no location (off duty or no signal)'));
  // replaceChildren() would print a null as the text "null"
  $('route-summary').replaceChildren(...stats);
}

function renderStops() {
  $('route-stops').replaceChildren(...route.stops.map((s, n) => {
    const address = el('div', { class: 'address muted' }, '…');
    lookupAddress(s.lat, s.lng).then((text) => { address.textContent = text || `${s.lat.toFixed(5)}, ${s.lng.toFixed(5)}`; });
    const calls = callsDuring(s.from, s.to);
    return el('li', { onclick: () => focusStop(n) },
      el('div', {}, el('b', {}, `${timeText(s.from)}–${timeText(s.to)}`), ` · ${durationText(s.to - s.from)}`,
        calls.length ? ` · ☎ ${calls.length} ${calls.length === 1 ? 'call' : 'calls'}` : ''),
      address);
  }));
}

function focusStop(n) {
  const s = route.stops[n];
  followEnd = false;
  map.setView([s.lat, s.lng], Math.max(map.getZoom(), 16));
  setPlayhead(s.first, false);
}

/** Moves the time slider and the red marker on the map to point [i] */
function setPlayhead(i, pan) {
  const pt = route?.points[i];
  if (!pt) return;
  $('route-slider').value = String(i);
  if (!playhead) {
    // Its own pane above the pins, so it stays visible on a stop
    if (!map.getPane('playhead')) map.createPane('playhead').style.zIndex = 640;
    playhead = L.circleMarker([pt.lat, pt.lng], { pane: 'playhead', radius: 9, color: '#fff', weight: 3, fillColor: '#ff3b30', fillOpacity: 1 })
      .addTo(routeLayer);
  }
  playhead.setLatLng([pt.lat, pt.lng]);
  if (pan && !map.getBounds().pad(-0.1).contains(playhead.getLatLng())) map.panTo(playhead.getLatLng());
  const stopIndex = route.stops.findIndex((s) => i >= s.first && i <= s.last);
  const stop = route.stops[stopIndex];
  $('route-at').replaceChildren(
    el('b', {}, new Date(pt.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })),
    stop
      ? ` · Stop ${stopIndex + 1} (${timeText(stop.from)}–${timeText(stop.to)})`
      : (kmh(pt) !== null ? ` · ${kmh(pt)} km/h` : ''),
    el('div', {}, el('a', { href: mapsLink(pt.lat, pt.lng), target: '_blank', rel: 'noopener' }, `${pt.lat.toFixed(5)}, ${pt.lng.toFixed(5)}`))
  );
}

$('route-slider').addEventListener('input', () => {
  if (!route) return;
  const i = +$('route-slider').value;
  followEnd = i === route.points.length - 1;
  setPlayhead(i, true);
});

function mapsLink(lat, lng) {
  return `https://www.google.com/maps?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
}

function clearRoute(hideBox = true) {
  if (routeRef) { off(routeRef); routeRef = null; }
  if (routeLayer) routeLayer.clearLayers();
  stopRouteCalls();
  playhead = null;
  route = null;
  $('route-summary').classList.add('hidden');
  $('route-player').classList.add('hidden');
  $('route-stops-wrap').classList.add('hidden');
  $('route-info').textContent = '';
  if (hideBox) $('route-box').classList.add('hidden');
}

$('route-day').addEventListener('change', showRoute);
$('route-clear').addEventListener('click', () => { state.selectedRider = null; clearRoute(); renderMap(); });

// ---------- addresses ----------

// Street addresses of stops from OpenStreetMap's Nominatim. Its usage policy allows at most one
// request per second, so lookups are queued and remembered in this browser.
const addressCache = new Map();
let addressQueue = Promise.resolve();

function lookupAddress(lat, lng) {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`; // about 10 m
  if (addressCache.has(key)) return addressCache.get(key);
  const saved = localStorageGet('addr.' + key);
  if (saved) {
    const p = Promise.resolve(saved);
    addressCache.set(key, p);
    return p;
  }
  const p = addressQueue.then(async () => {
    try {
      const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&lat=${lat.toFixed(6)}&lon=${lng.toFixed(6)}`;
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) return '';
      const text = addressText(await res.json());
      if (text) localStorageSet('addr.' + key, text);
      return text;
    } catch {
      return '';
    } finally {
      await new Promise((r) => setTimeout(r, 1100));
    }
  });
  addressQueue = p.catch(() => {});
  p.then((text) => { if (!text) addressCache.delete(key); }); // failed: try again next time
  addressCache.set(key, p);
  return p;
}

function addressText(data) {
  const a = data?.address || {};
  const street = a.road ? (a.house_number ? `${a.house_number} ${a.road}` : a.road) : null;
  const parts = [data?.name || null, street, a.neighbourhood || a.suburb || a.quarter || null,
    a.city || a.town || a.village || a.county || null];
  const unique = parts.filter((x, i) => x && parts.indexOf(x) === i);
  if (unique.length) return unique.join(', ');
  return (data?.display_name || '').split(', ').slice(0, 3).join(', ');
}

// ---------- report (CSV for Excel) ----------

function parseDay(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/** A CSV cell. Text typed by riders can start with = + - @, which Excel would run as a formula. */
function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function downloadReport() {
  const uid = state.selectedRider;
  const endKey = $('route-day').value;
  if (!uid || !endKey) return;
  const button = $('report-download');
  const msg = $('report-msg');
  const count = +$('report-range').value;
  const days = [];
  for (let k = count - 1; k >= 0; k--) {
    const d = parseDay(endKey);
    d.setDate(d.getDate() - k);
    days.push(dayKey(d));
  }
  button.disabled = true;
  try {
    msg.textContent = 'Loading the route…';
    const loaded = [];
    for (const day of days) {
      const snap = await get(ref(db, `tracks/${state.company}/${uid}/${day}`));
      const points = trackPoints(snap.val());
      const calls = callList((await get(ref(db, `calls/${state.company}/${uid}/${day}`))).val(), uid).sort((a, b) => a.start - b.start);
      if (points.length) loaded.push({ day, calls, ...analyseRoute(points) });
      else if (calls.length) loaded.push({ day, calls, points: [], stops: [], gaps: [], km: 0, topSpeed: 0 });
    }
    if (!loaded.length) { msg.textContent = 'No route in this period.'; return; }

    const allStops = loaded.flatMap((d) => d.stops);
    for (let n = 0; n < allStops.length; n++) {
      msg.textContent = `Looking up addresses ${n + 1} of ${allStops.length}…`;
      allStops[n].address = await lookupAddress(allStops[n].lat, allStops[n].lng);
    }

    const r = state.riders.get(uid);
    const name = riderName(uid, state.live[uid]);
    const lines = [
      ['Rider', name], ['Phone', r?.phone || state.live[uid]?.phone || ''], ['Company', state.company],
      ['Period', days.length > 1 ? `${days[0]} to ${days[days.length - 1]}` : days[0]], [],
      ['Date', 'Distance (km)', 'Start', 'End', 'Stops', 'Stopped (min)', 'No location (min)', 'Top speed (km/h)', 'Calls', 'Answered']
    ];
    for (const d of loaded) {
      const has = d.points.length > 0;
      lines.push([d.day, d.km.toFixed(1), has ? timeText(d.points[0].t) : '', has ? timeText(d.points[d.points.length - 1].t) : '', d.stops.length,
        Math.round(d.stops.reduce((s, x) => s + x.to - x.from, 0) / 60000),
        Math.round(d.gaps.reduce((s, g) => s + g.to - g.from, 0) / 60000), d.topSpeed || '',
        d.calls.length, d.calls.filter((c) => c.result === 'answered').length]);
    }
    lines.push([], ['Date', 'From', 'To', 'Minutes', 'What', 'Speed (km/h)', 'Latitude', 'Longitude', 'Address', 'Map']);
    for (const d of loaded) {
      // Calls go between the route lines at their time
      const pending = [...d.calls];
      const flushCalls = (until) => {
        while (pending.length && pending[0].start <= until) {
          const c = pending.shift();
          const hasFix = typeof c.lat === 'number' && typeof c.lng === 'number';
          lines.push([d.day, timeText(c.start), '', c.talk ? Math.round(c.talk / 6) / 10 : '',
            `Call ${c.dir === 'in' ? 'from' : 'to'} ${c.number}${c.name ? ' (' + c.name + ')' : ''}: ${RESULT_TEXT[c.result] || c.result}${c.talk ? ' ' + talkText(c.talk) : ''}${c.onDuty ? '' : ' (off duty)'}`,
            '', hasFix ? c.lat.toFixed(6) : '', hasFix ? c.lng.toFixed(6) : '', '', hasFix ? mapsLink(c.lat, c.lng) : '']);
        }
      };
      const stopAt = new Map(d.stops.map((s, n) => [s.first, { ...s, n }]));
      const gapAfter = new Map(d.gaps.map((g) => [g.after, g]));
      for (let i = 0; i < d.points.length; i++) {
        flushCalls(d.points[i].t);
        const s = stopAt.get(i);
        if (s) {
          lines.push([d.day, timeText(s.from), timeText(s.to), Math.round((s.to - s.from) / 60000), `Stop ${s.n + 1}`, '',
            s.lat.toFixed(6), s.lng.toFixed(6), s.address || '', mapsLink(s.lat, s.lng)]);
          i = s.last;
        } else {
          const pt = d.points[i];
          lines.push([d.day, timeText(pt.t), '', '', 'Moving', kmh(pt) ?? '', pt.lat.toFixed(6), pt.lng.toFixed(6), '', mapsLink(pt.lat, pt.lng)]);
        }
        const g = gapAfter.get(i);
        if (g) lines.push([d.day, timeText(g.from), timeText(g.to), Math.round((g.to - g.from) / 60000), 'No location (off duty or no signal)']);
      }
      flushCalls(Infinity);
    }
    const file = `route_${name.replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '') || 'rider'}_${days[0]}${days.length > 1 ? '_to_' + days[days.length - 1] : ''}.csv`;
    saveCsv(lines, file);
    msg.textContent = `Downloaded ${file}`;
  } catch (err) {
    msg.textContent = 'Cannot make the report: ' + err.message;
  } finally {
    button.disabled = false;
  }
}

$('report-download').addEventListener('click', downloadReport);

/** Deletes the rider's routes older than KEEP_DAYS (no server code runs this otherwise) */
async function pruneOldDays(uid) {
  try {
    const cutoff = dayKey(new Date(Date.now() - KEEP_DAYS * DAY));
    const old = await get(dbQuery(ref(db, `tracks/${state.company}/${uid}`), orderByKey(), endAt(cutoff)));
    const days = Object.keys(old.val() || {}).filter((d) => d < cutoff);
    await Promise.all(days.map((d) => remove(ref(db, `tracks/${state.company}/${uid}/${d}`))));
    const callCutoff = dayKey(new Date(Date.now() - KEEP_CALL_DAYS * DAY));
    const oldCalls = await get(dbQuery(ref(db, `calls/${state.company}/${uid}`), orderByKey(), endAt(callCutoff)));
    const callDays = Object.keys(oldCalls.val() || {}).filter((d) => d < callCutoff);
    await Promise.all(callDays.map((d) => remove(ref(db, `calls/${state.company}/${uid}/${d}`))));
  } catch (err) {
    console.warn('Prune failed', err);
  }
}

// ---------- calls ----------

// calls/{company}/{uid}/{yyyy-MM-dd}/{id}: number, dir (in/out), result, start, talk (s), onDuty,
// and lat/lng when the rider was on duty. Written by the app at the end of each call.
const KEEP_CALL_DAYS = 90;
const RESULT_TEXT = {
  answered: 'Answered', no_answer: 'No answer', busy: 'Busy', declined: 'Declined',
  cancelled: 'Cancelled', missed: 'Missed', failed: 'Failed'
};
const callsByRider = new Map();   // uid -> calls of the day shown in the Calls tab
let callRefs = [];
let watchedCallKey = '';

function talkText(s) {
  if (!s) return '–';
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function callList(val, uid) {
  return Object.entries(val || {})
    .map(([id, c]) => ({ id, uid, ...c }))
    .filter((c) => typeof c.start === 'number');
}

function callText(c) {
  const who = c.name ? `${c.number} (${c.name})` : c.number;
  return `${timeText(c.start)} · ${c.dir === 'in' ? 'Incoming from' : 'Outgoing to'} ${who} · ${RESULT_TEXT[c.result] || c.result}` +
    (c.talk ? ` ${talkText(c.talk)}` : '');
}

function watchCalls() {
  if (!state.company) return;
  if (!$('calls-day').value) $('calls-day').value = dayKey(new Date());
  const day = $('calls-day').value;
  const key = `${state.company}/${day}/${[...state.riders.keys()].sort().join(',')}`;
  renderCallRiderOptions();
  if (key === watchedCallKey) return;
  stopCalls();
  watchedCallKey = key;
  $('calls-msg').textContent = '';
  for (const uid of state.riders.keys()) {
    const r = ref(db, `calls/${state.company}/${uid}/${day}`);
    onValue(r, (snap) => {
      callsByRider.set(uid, callList(snap.val(), uid));
      renderCalls();
    }, (err) => { $('calls-msg').textContent = 'Cannot load calls: ' + err.message; });
    callRefs.push(r);
  }
  renderCalls();
}

function stopCalls() {
  callRefs.forEach((r) => off(r));
  callRefs = [];
  callsByRider.clear();
  watchedCallKey = '';
}

function renderCallRiderOptions() {
  const select = $('calls-rider');
  const current = select.value;
  select.replaceChildren(el('option', { value: '' }, 'All riders'),
    ...[...state.riders.entries()]
      .sort((a, b) => (a[1].name || '').localeCompare(b[1].name || ''))
      .map(([uid, r]) => el('option', { value: uid }, r.name || uid.slice(0, 8))));
  select.value = state.riders.has(current) ? current : '';
}

function callFilter(c) {
  const rider = $('calls-rider').value;
  const result = $('calls-result').value;
  const dir = $('calls-dir').value;
  return (!rider || c.uid === rider) &&
    (!result || (result === 'answered' ? c.result === 'answered' : c.result !== 'answered')) &&
    (!dir || c.dir === dir);
}

function renderCalls() {
  const calls = [...callsByRider.values()].flat().filter(callFilter).sort((a, b) => b.start - a.start);
  const answered = calls.filter((c) => c.result === 'answered');
  const stat = (value, label) => el('div', { class: 'stat' }, el('b', {}, value), el('span', {}, label));
  $('calls-summary').replaceChildren(
    stat(String(calls.length), 'calls'),
    stat(String(answered.length), 'answered'),
    stat(String(calls.length - answered.length), 'not answered'),
    stat(durationText(answered.reduce((s, c) => s + (c.talk || 0), 0) * 1000), 'talk time'),
    stat(`${calls.filter((c) => c.dir === 'out').length} / ${calls.filter((c) => c.dir === 'in').length}`, 'outgoing / incoming'),
    stat(String(calls.filter((c) => !c.onDuty).length), 'off duty')
  );
  const body = $('calls-body');
  if (!calls.length) {
    body.replaceChildren(el('tr', {}, el('td', { colspan: 7, class: 'muted' }, 'No calls on this day.')));
    return;
  }
  body.replaceChildren(...calls.map((c) => {
    const where = el('td', {});
    if (typeof c.lat === 'number' && typeof c.lng === 'number') {
      const address = el('div', { class: 'address muted' }, '…');
      lookupAddress(c.lat, c.lng).then((text) => { address.textContent = text || `${c.lat.toFixed(5)}, ${c.lng.toFixed(5)}`; });
      where.append(el('button', { class: 'link', onclick: () => showCallOnMap(c) }, 'Show on map'), address);
    } else {
      where.append(el('span', { class: 'muted' }, c.onDuty ? 'No GPS fix' : '–'));
    }
    return el('tr', {},
      el('td', {}, timeText(c.start)),
      el('td', {}, riderName(c.uid, state.live[c.uid])),
      el('td', {}, el('span', { class: `dir ${c.dir}` }, c.dir === 'in' ? 'In' : 'Out'), ' ',
        el('a', { href: `tel:${c.number}` }, c.number), c.name ? el('div', { class: 'muted' }, c.name) : null),
      el('td', {}, el('span', { class: `result ${c.result}` }, RESULT_TEXT[c.result] || c.result), c.code ? el('span', { class: 'muted' }, ` (${c.code})`) : null),
      el('td', {}, talkText(c.talk)),
      el('td', {}, c.onDuty ? 'On' : el('span', { class: 'muted' }, 'Off')),
      where
    );
  }));
}

/** The Map tab with the rider's route of that day, centred on the call */
function showCallOnMap(c) {
  switchTab('map');
  $('route-day').value = dayKey(new Date(c.start));
  selectRider(c.uid);
  map.setView([c.lat, c.lng], 17);
}

['calls-day'].forEach((id) => $(id).addEventListener('change', watchCalls));
['calls-rider', 'calls-result', 'calls-dir'].forEach((id) => $(id).addEventListener('change', renderCalls));

// Call pins on the route of the rider shown on the map
let routeCallsRef = null;
let routeCallLayer = null;
let routeCalls = [];

function watchRouteCalls(uid, day) {
  stopRouteCalls();
  routeCallsRef = ref(db, `calls/${state.company}/${uid}/${day}`);
  onValue(routeCallsRef, (snap) => {
    routeCalls = callList(snap.val(), uid).sort((a, b) => a.start - b.start);
    drawRouteCalls();
    if (route) renderStops();
  }, (err) => console.warn('Calls not loaded', err));
}

function stopRouteCalls() {
  if (routeCallsRef) { off(routeCallsRef); routeCallsRef = null; }
  routeCalls = [];
  if (routeCallLayer) routeCallLayer.clearLayers();
}

function drawRouteCalls() {
  ensureMap();
  if (!routeCallLayer) routeCallLayer = L.layerGroup().addTo(map);
  routeCallLayer.clearLayers();
  for (const c of routeCalls) {
    if (typeof c.lat !== 'number' || typeof c.lng !== 'number') continue;
    L.marker([c.lat, c.lng], {
      icon: L.divIcon({ className: '', html: `<div class="call-pin ${c.result === 'answered' ? 'answered' : ''}">☎</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }),
      zIndexOffset: 400
    }).bindTooltip(el('span', {}, callText(c)), { direction: 'top' }).addTo(routeCallLayer);
  }
}

function callsDuring(from, to) {
  return routeCalls.filter((c) => c.start >= from && c.start <= to + 60000);
}

// Company setting: riders call only while on duty (companySettings/{company}/callsOnlyOnDuty)
function watchCompanySettings(code) {
  const settingRef = ref(db, `companySettings/${code}/callsOnlyOnDuty`);
  onValue(settingRef, (snap) => { $('calls-only-duty').checked = snap.val() !== false; },
    (err) => console.warn('Settings not loaded', err));
  state.unsub.push(() => off(settingRef));
}

$('calls-only-duty').addEventListener('change', async (e) => {
  const on = e.target.checked;
  try {
    await set(ref(db, `companySettings/${state.company}/callsOnlyOnDuty`), on);
  } catch (err) {
    e.target.checked = !on;
    alert('Could not save: ' + err.message);
  }
});

async function downloadCallsReport() {
  if (!state.company) return;
  const endKey = $('calls-day').value || dayKey(new Date());
  const count = +$('calls-range').value;
  const msg = $('calls-msg');
  const button = $('calls-download');
  const days = [];
  for (let k = count - 1; k >= 0; k--) {
    const d = parseDay(endKey);
    d.setDate(d.getDate() - k);
    days.push(dayKey(d));
  }
  button.disabled = true;
  try {
    msg.textContent = 'Loading calls…';
    const rider = $('calls-rider').value;
    const uids = rider ? [rider] : [...state.riders.keys()];
    const calls = [];
    for (const uid of uids) {
      for (const day of days) {
        const snap = await get(ref(db, `calls/${state.company}/${uid}/${day}`));
        calls.push(...callList(snap.val(), uid).map((c) => ({ ...c, day })));
      }
    }
    const shown = calls.filter(callFilter).sort((a, b) => a.start - b.start);
    if (!shown.length) { msg.textContent = 'No calls in this period.'; return; }
    // Street addresses (one request per second): up to MAX_LOOKUPS places, the rest get a map link
    const MAX_LOOKUPS = 150;
    const located = shown.filter((c) => typeof c.lat === 'number' && typeof c.lng === 'number');
    for (let n = 0; n < located.length && n < MAX_LOOKUPS; n++) {
      msg.textContent = `Looking up addresses ${n + 1} of ${Math.min(located.length, MAX_LOOKUPS)}…`;
      located[n].address = await lookupAddress(located[n].lat, located[n].lng);
    }
    const lines = [
      ['Company', state.company],
      ['Period', days.length > 1 ? `${days[0]} to ${days[days.length - 1]}` : days[0]],
      ['Calls', shown.length, 'Answered', shown.filter((c) => c.result === 'answered').length],
      [],
      ['Date', 'Time', 'Rider', 'Rider phone', 'Direction', 'Number', 'Name', 'Result', 'SIP code', 'Talk (m:ss)', 'Talk (s)', 'On duty', 'Latitude', 'Longitude', 'Address', 'Map']
    ];
    for (const c of shown) {
      const r = state.riders.get(c.uid);
      const hasFix = typeof c.lat === 'number' && typeof c.lng === 'number';
      lines.push([c.day, timeText(c.start), riderName(c.uid, state.live[c.uid]), r?.phone || '',
        c.dir === 'in' ? 'Incoming' : 'Outgoing', c.number, c.name || '', RESULT_TEXT[c.result] || c.result, c.code || '',
        talkText(c.talk), c.talk || 0, c.onDuty ? 'Yes' : 'No',
        hasFix ? c.lat.toFixed(6) : '', hasFix ? c.lng.toFixed(6) : '', c.address || '', hasFix ? mapsLink(c.lat, c.lng) : '']);
    }
    const file = `calls_${state.company}_${days[0]}${days.length > 1 ? '_to_' + days[days.length - 1] : ''}.csv`;
    saveCsv(lines, file);
    msg.textContent = `Downloaded ${file}` + (located.length > MAX_LOOKUPS ? ` (addresses for the first ${MAX_LOOKUPS} places)` : '');
  } catch (err) {
    msg.textContent = 'Cannot make the report: ' + err.message;
  } finally {
    button.disabled = false;
  }
}

$('calls-download').addEventListener('click', downloadCallsReport);

/** Saves [lines] as a CSV file Excel opens (BOM so Bangla text reads as UTF-8) */
function saveCsv(lines, file) {
  const csv = '\ufeff' + lines.map((row) => row.map(csvCell).join(',')).join('\r\n');
  const link = el('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), download: file });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}

// ---------- riders ----------

function renderRiders() {
  const body = $('riders-body');
  const rows = [...state.riders.entries()].sort((a, b) => {
    const order = { pending: 0, active: 1, expired: 2, blocked: 3 };
    return order[riderStatus(a[1])] - order[riderStatus(b[1])] || (a[1].name || '').localeCompare(b[1].name || '');
  });
  const pending = rows.filter(([, r]) => riderStatus(r) === 'pending').length;
  $('pending-badge').textContent = pending;
  $('pending-badge').classList.toggle('hidden', !pending);
  if (!rows.length) {
    body.replaceChildren(el('tr', {}, el('td', { colspan: 6, class: 'muted' }, 'No riders yet. Give riders your company code.')));
    return;
  }
  body.replaceChildren(...rows.map(([uid, r]) => {
    const status = riderStatus(r);
    const exp = toMillis(r.expiresAt);
    const statusText = {
      pending: 'Waiting for approval',
      active: `Active until ${dateText(exp)}`,
      expired: `Expired ${dateText(exp)}`,
      blocked: 'Blocked'
    }[status];
    const days = el('select', {}, ...[30, 90, 365].map((d) => el('option', { value: d }, `${d} days`)));
    const actions = el('div', { class: 'row' });
    if (status === 'active') {
      actions.append(days, el('button', { onclick: () => approve(uid, r, +days.value, true) }, 'Extend'));
      actions.append(el('button', { class: 'danger', onclick: () => block(uid, r) }, 'Block'));
    } else {
      actions.append(days, el('button', { class: 'primary', onclick: () => approve(uid, r, +days.value, false) }, status === 'pending' ? 'Approve' : 'Renew'));
    }
    actions.append(el('button', { class: 'link danger', onclick: () => removeRider(uid, r) }, 'Delete'));
    return el('tr', {},
      el('td', {}, r.name || ''),
      el('td', {}, r.phone ? el('a', { href: `tel:${r.phone}` }, r.phone) : ''),
      el('td', { class: 'muted' }, r.device || ''),
      el('td', {}, el('span', { class: `status ${status}` }, statusText)),
      el('td', {}, el('button', { class: 'link', onclick: () => editSip(uid, r) }, r.sipUsername ? `${r.sipUsername}@${r.sipDomain || ''}` : 'Set up')),
      el('td', {}, actions)
    );
  }));
}

async function approve(uid, r, days, extend) {
  const now = Date.now();
  const current = toMillis(r.expiresAt);
  const base = extend && current && current > now ? current : now;
  const expires = new Date(base + days * DAY);
  try {
    await updateDoc(doc(fs, 'devices', uid), {
      approved: true,
      expiresAt: Timestamp.fromDate(expires),
      approvedAt: r.approvedAt || serverTimestamp()
    });
    // Lets the rider's phone write its location until then (database.rules.json)
    await set(ref(db, `members/${state.company}/${uid}`), expires.getTime());
  } catch (err) {
    alert('Could not approve: ' + err.message);
  }
}

async function block(uid, r) {
  if (!confirm(`Block ${r.name || 'this rider'}? The app locks on their phone.`)) return;
  try {
    await updateDoc(doc(fs, 'devices', uid), { approved: false });
    await remove(ref(db, `members/${state.company}/${uid}`));
    await remove(ref(db, `live/${state.company}/${uid}`));
  } catch (err) {
    alert('Could not block: ' + err.message);
  }
}

async function removeRider(uid, r) {
  if (!confirm(`Delete ${r.name || 'this rider'}? They have to send a new request to use the app again.`)) return;
  try {
    await remove(ref(db, `members/${state.company}/${uid}`));
    await remove(ref(db, `live/${state.company}/${uid}`));
    await deleteDoc(doc(fs, 'devices', uid));
  } catch (err) {
    alert('Could not delete: ' + err.message);
  }
}

function editSip(uid, r) {
  const dialog = $('sip-dialog');
  $('sip-title').textContent = `SIP account · ${r.name || 'rider'}`;
  $('sip-user').value = r.sipUsername || '';
  $('sip-pass').value = r.sipPassword || '';
  $('sip-domain').value = r.sipDomain || '';
  $('sip-port').value = r.sipPort || 5060;
  $('sip-msg').textContent = '';
  // Remove is offered when the record has any SIP field, even an empty one an older dashboard saved
  $('sip-remove').hidden = !SIP_FIELDS.some((f) => f in r);
  $('sip-form').onsubmit = async (e) => {
    const action = e.submitter?.value;
    if (action === 'cancel') return; // the dialog just closes
    e.preventDefault(); // stays open until the write succeeds
    const user = $('sip-user').value.trim();
    const pass = $('sip-pass').value;
    const domain = $('sip-domain').value.trim();
    const remove = action === 'remove' || (!user && !pass && !domain);
    if (!remove && (!user || !pass || !domain)) {
      $('sip-msg').textContent = 'Fill in username, password and domain, or use Remove.';
      return;
    }
    // Removing deletes the fields: the app then deletes the account from the phone and unregisters it
    const data = remove
      ? Object.fromEntries(SIP_FIELDS.map((f) => [f, deleteField()]))
      : { sipUsername: user, sipPassword: pass, sipDomain: domain, sipPort: Number($('sip-port').value) || 5060, sipDisplayName: r.name || '' };
    try {
      await updateDoc(doc(fs, 'devices', uid), data);
      dialog.close();
    } catch (err) {
      $('sip-msg').textContent = (remove ? 'Could not remove: ' : 'Could not save: ') + err.message;
    }
  };
  dialog.showModal();
}

const SIP_FIELDS = ['sipUsername', 'sipPassword', 'sipDomain', 'sipPort', 'sipDisplayName'];

// ---------- companies (main admin) ----------

function renderCompanies() {
  const body = $('companies-body');
  const rows = [...state.companies.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  if (!rows.length) {
    body.replaceChildren(el('tr', {}, el('td', { colspan: 5, class: 'muted' }, 'No companies yet.')));
    return;
  }
  body.replaceChildren(...rows.map(([code, c]) => {
    const exp = toMillis(c.expiresAt);
    const ended = exp && exp < Date.now();
    const days = el('select', {}, ...[30, 90, 365].map((d) => el('option', { value: d }, `${d} days`)), el('option', { value: 0 }, 'No limit'));
    const status = c.blocked ? el('span', { class: 'status blocked' }, 'Blocked')
      : el('span', { class: `status ${ended ? 'expired' : 'active'}` }, exp ? (ended ? `Ended ${dateText(exp)}` : `Until ${dateText(exp)}`) : 'No limit');
    return el('tr', {},
      el('td', {}, el('b', {}, code)),
      el('td', {}, c.name || ''),
      el('td', {}, (c.adminEmails || []).join(', ') || el('span', { class: 'muted' }, 'none'),
        ' ', el('button', { class: 'link', onclick: () => addCompanyAdmin(code) }, '+ Add')),
      el('td', {}, status),
      el('td', {}, el('div', { class: 'row' }, days, el('button', { onclick: () => extendCompany(code, c, +days.value) }, 'Extend'),
        c.blocked
          ? el('button', { onclick: () => setCompanyBlocked(code, c, false) }, 'Unblock')
          : el('button', { class: 'danger', onclick: () => setCompanyBlocked(code, c, true) }, 'Block'),
        el('button', { class: 'danger', onclick: () => deleteCompany(code, c) }, 'Delete')))
    );
  }));
}

function companyExpiry(days, from = Date.now()) {
  return Timestamp.fromDate(days > 0 ? new Date(from + days * DAY) : FAR_FUTURE);
}

/** Creates a Firebase email/password user without signing the main admin out */
async function createAdminAccount(email, password) {
  const second = initializeApp(firebaseConfig, 'create-' + Date.now());
  try {
    const secondAuth = getAuth(second);
    if (EMULATOR) connectAuthEmulator(secondAuth, 'http://127.0.0.1:9099', { disableWarnings: true });
    const cred = await createUserWithEmailAndPassword(secondAuth, email, password);
    return cred.user.uid;
  } finally {
    await deleteApp(second);
  }
}

$('company-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('company-form-msg');
  const code = $('c-code').value.replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 20);
  const name = $('c-name').value.trim();
  const email = $('c-email').value.trim().toLowerCase();
  const password = $('c-password').value;
  if (code.length < 3) { msg.textContent = 'The code needs at least 3 letters or digits.'; return; }
  msg.textContent = 'Creating…';
  try {
    if ((await getDoc(doc(fs, 'companies', code))).exists()) { msg.textContent = `Code ${code} is already used.`; return; }
    const uid = await createAdminAccount(email, password);
    await setDoc(doc(fs, 'companies', code), {
      name,
      adminUids: [uid],
      adminEmails: [email],
      expiresAt: companyExpiry(+$('c-days').value),
      createdAt: serverTimestamp()
    });
    await set(ref(db, `companyAdmins/${code}/${uid}`), true);
    msg.textContent = `Company ${code} created. The admin signs in here with ${email}; riders type ${code} in the app.`;
    e.target.reset();
  } catch (err) {
    msg.textContent = err.code === 'auth/email-already-in-use'
      ? 'That email already has an account. Use another email for this company admin.'
      : 'Could not create: ' + err.message;
  }
});

async function extendCompany(code, c, days) {
  const current = toMillis(c.expiresAt);
  const from = current && current > Date.now() ? current : Date.now();
  try {
    await updateDoc(doc(fs, 'companies', code), { expiresAt: companyExpiry(days, from) });
  } catch (err) {
    alert('Could not extend: ' + err.message);
  }
}

async function addCompanyAdmin(code) {
  const email = prompt(`New admin email for ${code}:`)?.trim().toLowerCase();
  if (!email) return;
  const password = prompt(`Password for ${email} (at least 6 characters):`);
  if (!password) return;
  try {
    const uid = await createAdminAccount(email, password);
    await updateDoc(doc(fs, 'companies', code), { adminUids: arrayUnion(uid), adminEmails: arrayUnion(email) });
    await set(ref(db, `companyAdmins/${code}/${uid}`), true);
    alert(`${email} can now sign in and manage ${code}.`);
  } catch (err) {
    alert(err.code === 'auth/email-already-in-use' ? 'That email already has an account.' : 'Could not add: ' + err.message);
  }
}

/** Runs [change] on every rider record of a company, in batches (Firestore allows 500 writes each). */
async function forEachCompanyDevice(code, change) {
  const snap = await getDocs(query(collection(fs, 'devices'), where('companyId', '==', code)));
  for (let i = 0; i < snap.docs.length; i += 400) {
    const batch = writeBatch(fs);
    snap.docs.slice(i, i + 400).forEach((d) => change(batch, d.ref));
    await batch.commit();
  }
  return snap.size;
}

/**
 * Block: the company's riders are locked out (firestore.rules checks companies/{code}.blocked) and its
 * admins lose the live map, calls and routes. Nothing is deleted, so Unblock restores everything.
 */
async function setCompanyBlocked(code, c, blocked) {
  const name = c.name || code;
  if (!confirm(blocked
    ? `Block ${name} (${code})?\n\nIts riders' apps lock and their SIP accounts are removed from the phones. Its admins can no longer manage riders. Nothing is deleted: Unblock brings it back.`
    : `Unblock ${name} (${code})? Its approved riders can use the app again.`)) return;
  try {
    await updateDoc(doc(fs, 'companies', code), { blocked: blocked ? true : deleteField() });
    // Touch every rider record too: an open app re-checks its access as soon as its record changes
    await forEachCompanyDevice(code, (batch, ref) => batch.update(ref, { companyBlocked: blocked ? true : deleteField() }));
    // Realtime Database rules cannot read Firestore: take away (or give back) the admins' access there
    if (blocked) await remove(ref(db, `companyAdmins/${code}`));
    else await Promise.all((c.adminUids || []).map((uid) => set(ref(db, `companyAdmins/${code}/${uid}`), true)));
  } catch (err) {
    alert(`Could not ${blocked ? 'block' : 'unblock'}: ` + err.message);
  }
}

/** Delete: the company, its rider records and all its live, call and route data. Cannot be undone. */
async function deleteCompany(code, c) {
  const typed = prompt(`Delete ${c.name || code} for good?\n\nThis deletes the company, all its rider records (their apps lock and the SIP accounts are removed from the phones), and all its call reports and routes. It cannot be undone.\n\nType the code ${code} to confirm:`);
  if (typed == null) return;
  if (typed.trim().toUpperCase() !== code) { alert('The code did not match. Nothing was deleted.'); return; }
  try {
    const riders = await forEachCompanyDevice(code, (batch, ref) => batch.delete(ref));
    await Promise.all(['companyAdmins', 'members', 'live', 'companySettings', 'calls', 'tracks']
      .map((path) => remove(ref(db, `${path}/${code}`))));
    await deleteDoc(doc(fs, 'companies', code));
    if (state.company === code) { stopCompany(); state.company = null; }
    alert(`${code} deleted (${riders} rider record${riders === 1 ? '' : 's'}).\n\nIts admin sign-ins (${(c.adminEmails || []).join(', ') || 'none'}) still exist in Firebase Authentication: they can no longer see anything, but delete them in the Firebase console if you want to reuse those emails.`);
  } catch (err) {
    alert('Could not delete: ' + err.message);
  }
}
