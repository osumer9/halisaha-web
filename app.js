'use strict';

const API = (window.HALISAHA_CONFIG?.apiUrl || '').replace(/\/$/, '');
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

const state = {
  matches: [],
  tab: 'upcoming',
  unlocked: new Map(),  // maç id -> { data, key, proof, revision }
  views: new Map(),     // maç id -> 'pitch' | 'list'
  pendingId: null,
  sheet: null,          // açık oyuncu penceresi: { mid, pid }
  busy: false,
  loadError: ''
};

const TEAMS = {
  A: { label: 'Takım A', emoji: '🟠' },
  B: { label: 'Takım B', emoji: '🔵' },
  bench: { label: 'Bekleyenler', emoji: '⏳' },
  reserve: { label: 'Yedekler', emoji: '🔁' }
};

// ---------- Yardımcılar ----------
const enc = new TextEncoder(), dec = new TextDecoder();
const esc = x => String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const bytesToB64 = arr => btoa(String.fromCharCode(...arr));
const b64ToBytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const money = v => new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY', maximumFractionDigits: 0 }).format(v);
const when = m => new Date(m.dateTime);
const isPast = m => when(m).getTime() < Date.now();
const fmt = (d, o) => d.toLocaleString('tr-TR', o);
const clock = d => fmt(d, { hour: '2-digit', minute: '2-digit' });
const longDay = d => fmt(d, { day: 'numeric', month: 'long', weekday: 'long' });
const byDate = (a, b) => a.dateTime.localeCompare(b.dateTime);
const findMatch = id => state.matches.find(m => m.id === id);
// Takım listesi: kaleci her zaman en üstte.
const teamOf = (d, team) => d.players.filter(p => p.team === team).sort((a, b) => Number(!!b.goalkeeper) - Number(!!a.goalkeeper));
// Kadro = oynayacaklar (A, B, bekleyenler). Yedekler kapasite dışında, kayıt sırasıyla bekler.
const roster = d => d.players.filter(p => p.team !== 'reserve');
const reserves = d => d.players.filter(p => p.team === 'reserve');
const paidCount = d => roster(d).filter(p => p.paid).length;
const isHttpUrl = s => { try { return ['https:', 'http:'].includes(new URL(s).protocol); } catch { return false; } };

// İsim karşılaştırması: büyük/küçük harf ve Türkçe karakter farkı gözetmez ("Oğul" = "ogul").
const nameKey = s => String(s || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('tr-TR').replace(/ı/g, 'i')
  .normalize('NFD').replace(/[̀-ͯ]/g, '');

// Öncelikli kayıt: "Haftaya kopyala" ile açılan maçta, önceki maçın kadrosu belirlenen süre boyunca
// tek başına yazılabilir; süre bitince herkese açılır. Hesap olmadığı için kontrol isimle yapılır.
const priorityActive = d => !!d.priority && Date.now() < Date.parse(d.priority.until);
const inPriority = (d, name) => d.priority.players.some(pp => nameKey(pp.name) === nameKey(name));
const priorityWaiting = d => d.priority.players.filter(pp => !d.players.some(p => nameKey(p.name) === nameKey(pp.name)));
const priorityUntil = d => { const t = new Date(d.priority.until); return `${dayLabel(t)} ${clock(t)}`; };
// Önceki maçtaki mevkisi: kayıtta adına dokununca seçili gelir.
const lastPos = pp => (pp.goalkeeper ? 'GK' : LINES.includes(pp.pos) ? pp.pos : 'ANY');

// IBAN boşluksuz ve büyük harfle saklanır; ekranda 4'lü gruplar halinde gösterilir.
const normalizeIban = s => String(s || '').replace(/\s+/g, '').toUpperCase();
const groupIban = s => s.replace(/(.{4})/g, '$1 ').trim();
// Uzunluk ve mod-97 kontrol hanesi: yazım hatası olan IBAN'ı kaydetmeden yakalar.
function isValidIban(s) {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  if (s.startsWith('TR') && s.length !== 26) return false;
  let rem = 0;
  for (const ch of s.slice(4) + s.slice(0, 4)) {
    for (const digit of /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55)) rem = (rem * 10 + Number(digit)) % 97;
  }
  return rem === 1;
}

// Form alanlarından IBAN ve alıcı adını okur; IBAN hatalıysa hata fırlatır.
function readIban(form) {
  const iban = normalizeIban(form.elements.iban.value);
  if (iban && !isValidIban(iban)) throw Error('IBAN hatalı görünüyor, rakamları kontrol et.');
  return { iban, ibanName: form.elements.ibanName.value.trim() };
}

function applyIban(d, { iban, ibanName }) {
  if (iban) d.iban = iban; else delete d.iban;
  if (iban && ibanName) d.ibanName = ibanName; else delete d.ibanName;
}

// Saha ücreti kapasiteye değil kadrodaki oyuncu sayısına bölünür; ücret eksik kalmasın diye yukarı yuvarlanır.
function priceText(d) {
  if (!(d.price > 0)) return '';
  const n = roster(d).length;
  return n ? `Kişi başı ${money(Math.ceil(d.price / n))}` : `Saha ücreti ${money(d.price)}`;
}

// Maç sonu istatistikleri, oyuncu başına sayı olarak tutulur.
const STATS = [
  { key: 'goals', icon: '⚽', label: 'Gol', title: 'Goller' },
  { key: 'assists', icon: '👟', label: 'Asist', title: 'Asistler' },
  { key: 'ownGoals', icon: '🙈', label: 'Kendi kalesine', title: 'Kendi kalesine' }
];
const statOf = (p, key) => Number(p[key]) || 0;

// "Emre (3), Can (2), Oğul" — en çok yapan başta.
function statText(d, key) {
  return d.players.filter(p => statOf(p, key) > 0).sort((a, b) => statOf(b, key) - statOf(a, key))
    .map(p => (statOf(p, key) > 1 ? `${p.name} (${statOf(p, key)})` : p.name)).join(', ');
}

// İsim yanına: "⚽3 👟 🙈"
const statBadges = p => STATS.map(s => {
  const n = statOf(p, s.key);
  return n ? `${s.icon}${n > 1 ? n : ''}` : '';
}).filter(Boolean).join(' ');

function winnerText(r) {
  if (r.A === r.B) return 'Berabere';
  return `${r.A > r.B ? 'A' : 'B'} kazandı`;
}

// ---------- Diziliş ----------
// Her saha oyuncusunun bir mevkisi var: D (defans), M (orta saha), F (forvet).
// Takımın dizilişi bu sayılardan oluşur; hazır diziliş seçilince mevkiler sırayla yeniden dağıtılır.
const LINES = ['D', 'M', 'F'];
const LINE_NAMES = { D: 'Defans', M: 'Orta saha', F: 'Forvet' };
// Mevki (pos) oyuncunun kendisine ait; yoksa "Farketmez" (ANY): takımda nerede eksik varsa oraya girer.
const POS_NAMES = { ...LINE_NAMES, ANY: 'Farketmez' };
const POS_SHORT = { D: 'DEF', M: 'OS', F: 'FOR', ANY: 'FARKETMEZ' };
const posOf = p => (LINES.includes(p.pos) ? p.pos : 'ANY');
// Takım dışındaki (bekleyen/yedek) saha oyuncularının mevkisi isim yanında gösterilir.
const offTeamPos = p => (p.team !== 'A' && p.team !== 'B' && !p.goalkeeper ? posOf(p) : '');
const PRESETS = {
  1: [[0, 1, 0]],
  2: [[1, 0, 1]],
  3: [[1, 1, 1], [2, 0, 1], [1, 0, 2]],
  4: [[2, 1, 1], [1, 2, 1], [2, 0, 2], [1, 1, 2]],
  5: [[2, 2, 1], [3, 1, 1], [2, 1, 2], [1, 3, 1], [1, 2, 2]],
  6: [[3, 2, 1], [2, 3, 1], [3, 1, 2], [2, 2, 2], [1, 3, 2]],
  7: [[3, 3, 1], [3, 2, 2], [2, 3, 2], [3, 1, 3], [2, 4, 1]],
  8: [[3, 4, 1], [4, 3, 1], [3, 3, 2], [4, 2, 2], [3, 2, 3]],
  9: [[4, 4, 1], [3, 4, 2], [4, 3, 2], [3, 3, 3], [4, 2, 3]],
  10: [[4, 4, 2], [4, 3, 3], [3, 5, 2], [4, 5, 1], [3, 4, 3]]
};
const shapeKey = shape => shape.join('-');
// Orta sahasız dizilişler kısaca yazılır (2-0-1 → 2-1); diğer boş hatlar karışmasın diye 0 olarak kalır.
const shapeLabel = ([back, mid, front]) => {
  if (back + mid + front < 3) return ''; // 1-2 saha oyuncusunda diziliş anlamsız
  return mid === 0 && back > 0 && front > 0 ? `${back}-${front}` : [back, mid, front].join('-');
};

function presetsFor(n) {
  if (n < 1) return [];
  if (PRESETS[n]) return PRESETS[n];
  const back = Math.ceil(n * 0.4), front = Math.max(1, Math.round(n * 0.2));
  return [[back, n - back - front, front]];
}

// Takımı kaleci + üç hatta ayırır. Mevkisi "Farketmez" olanlar (pos yok) her seferinde
// varsayılan dizilişte en çok eksiği olan hatta yerleşir; eşitlikte en boş hat seçilir.
function lineup(d, team) {
  const people = d.players.filter(p => p.team === team);
  const gk = people.find(p => p.goalkeeper);
  const outfield = people.filter(p => p !== gk);
  const lines = { D: [], M: [], F: [] };
  const flexible = [];
  for (const p of outfield) (LINES.includes(p.pos) ? lines[p.pos] : flexible).push(p);
  const target = presetsFor(outfield.length)[0] || [0, 0, 0];
  const gap = k => target[LINES.indexOf(k)] - lines[k].length;
  const better = (k, best) => gap(k) > gap(best) || (gap(k) === gap(best) && lines[k].length < lines[best].length);
  for (const p of flexible) lines[LINES.reduce((best, k) => (better(k, best) ? k : best), 'M')].push(p);
  return { gk, lines, shape: LINES.map(k => lines[k].length) };
}

const orderedTeam = (d, team) => {
  if (team === 'reserve') return reserves(d);
  if (team === 'bench') return teamOf(d, 'bench');
  const { gk, lines } = lineup(d, team);
  return [...(gk ? [gk] : []), ...LINES.flatMap(k => lines[k])];
};

function dayLabel(d) {
  const midnight = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((midnight(d) - midnight(new Date())) / 864e5);
  if (diff === 0) return 'Bugün';
  if (diff === 1) return 'Yarın';
  if (diff > 1 && diff < 7) return fmt(d, { weekday: 'long' });
  return fmt(d, { day: 'numeric', month: 'long' });
}

let toastTimer;
function toast(message, kind = 'success') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), kind === 'error' ? 6000 : 3200);
}

// Açık bir pencere varsa hata onun içinde, yoksa alttaki bildirimde gösterilir.
function showError(message) {
  const slot = $$('dialog').find(d => d.open)?.querySelector('.dialog-error');
  if (slot) { slot.textContent = message; slot.hidden = false; }
  else toast(message, 'error');
}

function openDialog(id) {
  const d = document.getElementById(id);
  const err = d.querySelector('.dialog-error');
  if (err) err.hidden = true;
  d.showModal();
}
const closeDialog = id => document.getElementById(id).close();

function setBusy(flag) {
  state.busy = flag;
  $$('.modal button[type=submit], #newMatchButton, #playerDialog button, #playerDialog input').forEach(b => { b.disabled = flag; });
}

async function run(task, onFail) {
  if (state.busy) return;
  setBusy(true);
  try { await task(); }
  catch (err) { onFail?.(); showError(err.message); }
  finally { setBusy(false); }
}

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); return; } catch { /* aşağıdaki yönteme düş */ }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* yok */ }
  ta.remove();
  if (!ok) throw Error('Kopyalanamadı. Liste görünümünden elle seçip kopyalayabilirsin.');
}

// ---------- Sunucu ve şifreleme ----------
async function request(path, options = {}) {
  const r = await fetch(API + path, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
  let body;
  try { body = await r.json(); } catch { throw Error('Sunucu beklenmeyen yanıt verdi.'); }
  if (!r.ok) { const e = Error(body.error || `İstek hatası (${r.status})`); e.status = r.status; throw e; }
  return body;
}

async function derive(password, salt) {
  const material = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: b64ToBytes(salt), iterations: 250000, hash: 'SHA-256' }, material, 512));
  const key = await crypto.subtle.importKey('raw', bits.slice(0, 32), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const proof = bytesToB64(bits.slice(32));
  const verifier = bytesToB64(new Uint8Array(await crypto.subtle.digest('SHA-256', bits.slice(32))));
  return { key, proof, verifier };
}

async function encryptData(data, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(data)));
  return { iv: bytesToB64(iv), ciphertext: bytesToB64(new Uint8Array(ct)) };
}

async function decryptData(payload, key) {
  const result = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(payload.iv) }, key, b64ToBytes(payload.ciphertext));
  return JSON.parse(dec.decode(result));
}

async function loadMatches() {
  if (!API) { state.loadError = 'Kurulum eksik: config.js içine Worker adresini gir.'; render(); return; }
  try {
    const data = await request('/matches');
    state.matches = data.matches || [];
    state.loadError = '';
  } catch (e) {
    state.loadError = e.message;
    if (state.matches.length) toast(e.message, 'error');
  }
  render();
}

async function refreshUnlocked() {
  for (const [id, u] of state.unlocked) {
    const fresh = await request(`/matches/${id}`);
    if (fresh.revision !== u.revision) {
      u.data = await decryptData(fresh.record.payload, u.key);
      u.revision = fresh.revision;
    }
  }
}

async function unlock(id, password) {
  const server = await request(`/matches/${id}`);
  const derived = await derive(password, server.record.salt);
  let data;
  try { data = await decryptData(server.record.payload, derived.key); }
  catch { throw Error('Şifre yanlış.'); }
  state.unlocked.set(id, { data, key: derived.key, proof: derived.proof, revision: server.revision });
  location.hash = `mac=${id}`;
  render();
}

// newMeta verilirse saha adı, tarih/saat ve kişi sayısı da güncellenir (Worker'ın yeni sürümü gerekir).
async function save(id, change, newMeta) {
  const u = state.unlocked.get(id);
  if (!u) throw Error('Önce maçı aç.');
  const next = structuredClone(u.data);
  change(next);
  const meta = { ...findMatch(id), ...(newMeta || {}) };
  // Kadroda yer açıldıysa sıradaki yedekler bekleyenlere geçer.
  const promoted = [];
  let free = meta.capacity - roster(next).length;
  for (const p of next.players) {
    if (free <= 0) break;
    if (p.team === 'reserve') { p.team = 'bench'; promoted.push(p.name); free--; }
  }
  if (roster(next).length > meta.capacity) throw Error('Kadro dolu. Yedekten almak için önce kadrodan birinin çıkması lazım.');
  for (const t of ['A', 'B']) {
    if (next.players.filter(x => x.team === t && x.goalkeeper).length > 1) throw Error(`${TEAMS[t].label} kalesinde zaten bir kaleci var.`);
  }
  const payload = await encryptData(next, u.key);
  let response;
  try {
    response = await request(`/matches/${id}`, { method: 'PUT', body: JSON.stringify({ proof: u.proof, revision: u.revision, payload, ...(newMeta ? { meta: newMeta } : {}) }) });
  } catch (e) {
    if (e.status === 409 || e.message.includes('güncellendi')) {
      const fresh = await request(`/matches/${id}`);
      u.data = await decryptData(fresh.record.payload, u.key);
      u.revision = fresh.revision;
      Object.assign(findMatch(id), fresh.record.meta);
      render();
      throw Error('Bu sırada başka biri kadroyu değiştirdi. Güncel hali yüklendi, tekrar dene.');
    }
    throw e;
  }
  u.data = next;
  u.revision = response.revision;
  if (response.meta) Object.assign(findMatch(id), response.meta);
  render();
  // Eski Worker meta'yı sessizce yok sayar ve geri döndürmez; kullanıcıya söyle.
  if (newMeta && !response.meta) throw Error('Diğer bilgiler kaydedildi ama saha, tarih ve kişi sayısı değişmedi: sunucudaki Worker güncel değil.');
  return { promoted };
}

// ---------- Kadro işlemleri ----------
// pos: 'GK' (kaleci), 'D' | 'M' | 'F' ya da 'ANY' (Farketmez)
async function addPlayer(id, name, pos) {
  const u = state.unlocked.get(id);
  const goalkeeper = pos === 'GK';
  if (!name) throw Error('Adını yaz.');
  if (!goalkeeper && !LINES.includes(pos)) pos = undefined; // seçilmediyse Farketmez
  if (u.data.players.some(p => nameKey(p.name) === nameKey(name))) throw Error('Bu isim zaten kadroda.');
  if (priorityActive(u.data) && !inPriority(u.data, name)) {
    throw Error(`Şu an sadece geçen haftanın kadrosu yazılabiliyor. Herkese açılış: ${priorityUntil(u.data)}.`);
  }
  const result = { team: 'bench', place: 0 };
  await save(id, d => {
    if (roster(d).length >= findMatch(id).capacity) result.team = 'reserve';
    else if (goalkeeper) result.team = ['A', 'B'].find(t => !d.players.some(p => p.team === t && p.goalkeeper)) || 'bench';
    d.players.push({ id: crypto.randomUUID(), name, goalkeeper, team: result.team, ...(LINES.includes(pos) ? { pos } : {}) });
    result.place = reserves(d).length;
  });
  return result;
}

// pos verilirse oyuncunun mevkisi de değişir; verilmezse kendi mevkisiyle taşınır.
async function movePlayer(id, playerId, team, pos) {
  await save(id, d => {
    const p = d.players.find(x => x.id === playerId);
    if (!p) throw Error('Oyuncu bulunamadı.');
    if (pos) p.pos = pos;
    p.team = team;
  });
}

const shuffle = arr => {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
};

// Kadrodaki herkesi (A, B, bekleyenler) rastgele ama dengeli dağıtır: kaleciler ayrı takımlara,
// sonra defans, orta saha, forvet sırayla ikiye bölünür. Tek kalan, kişi sayısı az olan takıma gider.
// Yedekler dokunulmaz. Üçüncü kaleci olursa bekleyenlerde kalır; adları döner.
function arrangeTeams(d) {
  const size = { A: 0, B: 0 };
  const coin = () => (Math.random() < 0.5 ? 'A' : 'B');
  const put = (p, t) => { p.team = t; size[t]++; };
  const players = roster(d);
  const keepers = shuffle(players.filter(p => p.goalkeeper));
  const first = coin();
  keepers.forEach((p, i) => {
    if (i === 0) put(p, first);
    else if (i === 1) put(p, first === 'A' ? 'B' : 'A');
    else p.team = 'bench';
  });
  const outfield = players.filter(p => !p.goalkeeper);
  for (const pos of [...LINES, null]) {
    const group = shuffle(outfield.filter(p => (pos ? p.pos === pos : !LINES.includes(p.pos))));
    const inLine = { A: 0, B: 0 };
    for (const p of group) {
      let t;
      if (pos && inLine.A !== inLine.B) t = inLine.A < inLine.B ? 'A' : 'B';
      else if (size.A !== size.B) t = size.A < size.B ? 'A' : 'B';
      else t = coin();
      put(p, t);
      inLine[t]++;
    }
  }
  // Hat içi sıra da her seferinde değişsin.
  d.players = shuffle([...players]).concat(reserves(d));
  return keepers.slice(2).map(p => p.name);
}

async function applyFormation(id, team, shape) {
  await save(id, d => {
    const { lines } = lineup(d, team);
    const ordered = LINES.flatMap(k => lines[k]);
    if (ordered.length !== shape.reduce((a, b) => a + b, 0)) throw Error('Kadro bu sırada değişti, tekrar dene.');
    let i = 0;
    LINES.forEach((k, li) => { for (let c = 0; c < shape[li]; c++) ordered[i++].pos = k; });
  });
}

// Kalecilik değişince oyuncu takımdaysa bekleyenlere alınır; takımlar elle yeniden dengelenir.
async function setGoalkeeper(id, playerId, on) {
  const result = { moved: false, name: '' };
  await save(id, d => {
    const p = d.players.find(x => x.id === playerId);
    if (!p) throw Error('Oyuncu bulunamadı.');
    result.name = p.name;
    p.goalkeeper = on;
    if (p.team === 'A' || p.team === 'B') { p.team = 'bench'; result.moved = true; }
  });
  return result;
}

async function removePlayer(id, playerId) {
  return save(id, d => { d.players = d.players.filter(p => p.id !== playerId); });
}

async function setPaid(id, playerId, on) {
  let name = '';
  await save(id, d => {
    const p = d.players.find(x => x.id === playerId);
    if (!p) throw Error('Oyuncu bulunamadı.');
    name = p.name;
    if (on) p.paid = true; else delete p.paid;
  });
  return name;
}

function whatsappText(meta, d) {
  const dt = when(meta);
  const n = roster(d).length;
  const extra = reserves(d).length;
  const missing = meta.capacity - n;
  const paid = paidCount(d);
  const lines = [`⚽ *${meta.place}*`, `📅 ${longDay(dt)}, ${clock(dt)}`];
  if (d.result) lines.push(`🏁 *Skor:* Takım A ${d.result.A} - ${d.result.B} Takım B (${winnerText(d.result)})`);
  for (const s of STATS) {
    const text = statText(d, s.key);
    if (text) lines.push(`${s.icon} ${s.title}: ${text}`);
  }
  if (d.video && isHttpUrl(d.video)) lines.push(`🎥 Maç videosu: ${d.video}`);
  if (d.price > 0) lines.push(`💸 ${priceText(d)}${n ? ` (toplam ${money(d.price)})` : ''}${paid ? `, ${paid}/${n} ödedi` : ''}`);
  // IBAN kendi satırında ve boşluksuz: WhatsApp'ta tek dokunuşla tamamı seçilir.
  if (d.iban) lines.push(`🏦 IBAN${d.ibanName ? ` (${d.ibanName})` : ''}:`, d.iban);
  lines.push(`👥 ${n + extra}/${meta.capacity}${missing > 0 ? ` (${missing} kişi eksik)` : `, kadro tamam${extra ? `, ${extra} yedek` : ''}`}`);
  if (priorityActive(d)) {
    lines.push(`⭐ Önce geçen haftanın kadrosu yazılabiliyor. Herkese açılış: ${priorityUntil(d)}`);
    const waiting = priorityWaiting(d);
    if (waiting.length) lines.push(`🙋 Henüz yazılmayan: ${waiting.map(p => p.name).join(', ')}`);
  }
  if (d.notes) lines.push(`📝 ${d.notes}`);
  for (const t of ['A', 'B', 'bench', 'reserve']) {
    const people = orderedTeam(d, t);
    if ((t === 'bench' || t === 'reserve') && !people.length) continue;
    const shape = t === 'A' || t === 'B' ? shapeLabel(lineup(d, t).shape) : '';
    lines.push('', `${TEAMS[t].emoji} *${TEAMS[t].label}* (${people.length})${shape ? ` · ${shape}` : ''}`);
    if (!people.length) lines.push('—');
    people.forEach((p, i) => lines.push(`${i + 1}. ${p.name}${p.goalkeeper ? ' 🧤' : ''}${offTeamPos(p) ? ` (${POS_NAMES[offTeamPos(p)]})` : ''}${statBadges(p) ? ` ${statBadges(p)}` : ''}${paid && p.paid && t !== 'reserve' ? ' ✅' : ''}`));
  }
  return lines.join('\n');
}

// ---------- Çizim ----------
function render() {
  const upcoming = state.matches.filter(m => !isPast(m)).sort(byDate);
  const past = state.matches.filter(isPast).sort((a, b) => byDate(b, a));
  $('#upcomingCount').textContent = upcoming.length;
  $('#pastCount').textContent = past.length;
  $$('.tab').forEach(t => t.setAttribute('aria-selected', String(t.dataset.tab === state.tab)));
  renderNext(upcoming[0]);
  updateTitle();
  const items = state.tab === 'upcoming' ? upcoming : past;
  $('#matchList').innerHTML = items.length ? items.map(cardHtml).join('') : emptyHtml();
}

// Sekme başlığı: bağlantıdaki (#mac=…) maçın yeri ve günü; maç seçili değilse site adı.
function updateTitle() {
  const id = location.hash.match(/^#mac=([a-f0-9-]{36})$/)?.[1];
  const m = id && findMatch(id);
  const d = m && when(m);
  document.title = m ? `${m.place} · ${dayLabel(d)} ${clock(d)}` : 'Halı Saha';
}
window.addEventListener('hashchange', updateTitle);

function renderNext(next) {
  const el = $('#nextMatch');
  if (!next) {
    el.innerHTML = state.loadError ? '' : '<span class="next-empty">Sırada maç yok. İlk maçı sen kur.</span>';
    return;
  }
  const d = when(next);
  el.innerHTML = `<button type="button" class="next" data-action="next" data-id="${esc(next.id)}"><span class="next-when">${esc(dayLabel(d))} ${esc(clock(d))}</span><span class="next-place">${esc(next.place)}</span><span class="next-lead">sıradaki maç</span></button>`;
}

function emptyHtml() {
  if (state.loadError) return `<div class="empty"><strong>Maçlar yüklenemedi</strong><p>${esc(state.loadError)}</p>${API ? '<button class="btn" data-action="reload">Tekrar dene</button>' : ''}</div>`;
  if (state.tab === 'past') return '<div class="empty"><strong>Geçmiş maç yok</strong><p>Oynanan maçlar burada birikir.</p></div>';
  return '<div class="empty"><strong>Planlanmış maç yok</strong><p>Maçı kur, bağlantıyı gruba at, herkes kendini yazsın.</p><button class="btn primary" data-action="new">+ Maç ekle</button></div>';
}

function cardHtml(meta) {
  const u = state.unlocked.get(meta.id);
  const d = u?.data;
  const id = esc(meta.id);
  const dt = when(meta);
  const n = d ? roster(d).length : 0;
  const total = d ? d.players.length : 0;
  const extra = total - n;
  const missing = meta.capacity - n;
  const paid = d ? paidCount(d) : 0;
  let status;
  if (!d) {
    status = `<button class="btn primary" data-action="unlock" data-id="${id}">🔒 Maçı aç</button>`;
  } else if (d.result) {
    const { A, B } = d.result;
    status = `<div class="final" aria-label="Maç sonucu"><span class="tag a">A</span><b>${Number(A)}</b><i>:</i><b>${Number(B)}</b><span class="tag b">B</span></div><small class="${A === B ? 'draw' : A > B ? 'win-a' : 'win-b'}">${winnerText(d.result)}</small>`;
  } else {
    // Yedekler de sayılır: 17/16 = kadro dolu, 1 yedek.
    status = `<div class="count"><b>${total}</b>/${meta.capacity}</div><small class="${missing > 0 ? 'missing' : 'full'}">${missing > 0 ? `${missing} kişi eksik` : extra ? `Kadro tamam, ${extra} yedek` : 'Kadro tamam'}</small>`;
  }
  return `<article class="match${d ? ' open' : ''}${isPast(meta) ? ' past' : ''}" id="mac-${id}">
    <div class="match-top">
      <div class="date"><b>${dt.getDate()}</b><span>${esc(fmt(dt, { month: 'short' }))}</span></div>
      <div class="info">
        <h3>${esc(meta.place)}</h3>
        <p class="when"><span>${esc(fmt(dt, { weekday: 'long' }))}, ${esc(clock(dt))}</span>${d && d.price > 0 ? `<span class="price">${priceText(d)}</span>` : ''}${d && d.price > 0 && paid ? `<span class="paid-count">${paid}/${n} ödedi</span>` : ''}${d ? '' : `<span>${meta.capacity} kişilik</span>`}</p>
        ${d?.notes ? `<p class="notes">${esc(d.notes)}</p>` : ''}
        ${d?.iban ? `<div class="iban">
          <div class="iban-text"><small>IBAN${d.ibanName ? ` · ${esc(d.ibanName)}` : ''}</small><span>${esc(groupIban(d.iban))}</span></div>
          <button type="button" class="btn small" data-action="iban" data-id="${id}">📋 Kopyala</button>
        </div>` : ''}
        ${d ? `<button type="button" class="edit-link" data-action="edit" data-id="${id}">Maçı düzenle</button>` : ''}
      </div>
      <div class="status">${status}</div>
    </div>
    ${d ? `<div class="fill"><i style="width:${Math.min(100, (n / meta.capacity) * 100)}%"></i></div>${boardHtml(meta, d)}` : ''}
  </article>`;
}

function boardHtml(meta, d) {
  const id = esc(meta.id);
  const view = state.views.get(meta.id) || 'pitch';
  const full = roster(d).length >= meta.capacity;
  const started = isPast(meta);
  const video = d.video && isHttpUrl(d.video) ? d.video : '';
  const stats = STATS.map(s => {
    const text = statText(d, s.key);
    return text ? `<p class="scorers">${s.icon} <span>${s.title}:</span> ${esc(text)}</p>` : '';
  }).join('');
  const tab = (v, label) => `<button role="tab" aria-selected="${view === v}" data-action="view" data-view="${v}" data-id="${id}">${label}</button>`;
  // Maç başlamadan kayıt, başladıktan sonra sonuç ve video.
  const join = started ? '' : `<button class="btn primary" data-action="join" data-id="${id}">${full ? '+ Yedeğe yazıl' : '+ Kadroya yazıl'}</button>`;
  const arrange = started || roster(d).length < 2 ? '' : `<button class="btn" data-action="arrange" data-id="${id}">🎲 Otomatik diz</button>`;
  const videoBtn = video ? `<a class="btn primary" href="${esc(video)}" target="_blank" rel="noopener noreferrer">🎥 Maç videosu</a>` : '';
  const resultBtn = started ? `<button class="btn${d.result || video ? '' : ' primary'}" data-action="result" data-id="${id}">⚽ ${d.result || video ? 'Sonucu düzenle' : 'Sonucu gir'}</button>` : '';
  const waiting = priorityActive(d) ? priorityWaiting(d) : null;
  const priorityNote = waiting ? `<div class="priority-note">
      <p><b>⭐ Öncelik süresi.</b> Şu an sadece geçen haftanın kadrosu yazılabiliyor. Herkese açılış: <b>${esc(priorityUntil(d))}</b></p>
      ${waiting.length ? `<p class="small muted">Henüz yazılmayan (${waiting.length}): ${esc(waiting.map(p => p.name).join(', '))}</p>` : ''}
      <button type="button" class="edit-link" data-action="openNow" data-id="${id}">Şimdi herkese aç</button>
    </div>` : '';
  return `<div class="board">
    ${priorityNote}
    <div class="board-head">
      <div class="switch" role="tablist" aria-label="Görünüm">${tab('pitch', 'Saha')}${tab('list', 'Liste')}</div>
      ${d.result ? '' : `<div class="score" aria-label="Takım sayıları"><span class="tag a">A</span>${teamOf(d, 'A').length}<i>:</i>${teamOf(d, 'B').length}<span class="tag b">B</span></div>`}
    </div>
    ${stats ? `<div class="stats">${stats}</div>` : ''}
    ${view === 'pitch' ? pitchHtml(id, d) : rosterHtml(id, d)}
    <div class="board-actions">
      ${join}${arrange}${videoBtn}${resultBtn}
      <button class="btn" data-action="copyWeek" data-id="${id}">🔁 Haftaya kopyala</button>
      <button class="btn" data-action="copy" data-id="${id}">📋 Listeyi kopyala</button>
      <button class="btn" data-action="share" data-id="${id}">🔗 Bağlantıyı paylaş</button>
    </div>
  </div>`;
}

function chipHtml(mid, p, order) {
  const cls = { A: 'a', B: 'b', reserve: 'reserve' }[p.team] || 'bench';
  const badges = statBadges(p);
  const pos = offTeamPos(p);
  return `<div class="chip ${cls}${p.goalkeeper ? ' gk' : ''}" role="button" tabindex="0" draggable="true" data-action="player" data-id="${mid}" data-player="${esc(p.id)}" title="${esc(p.name)}">${order ? `<span class="ord">${order}</span>` : ''}${p.goalkeeper ? '<span aria-label="Kaleci">🧤</span>' : ''}<span class="nm">${esc(p.name)}</span>${pos ? `<span class="pos-tag" title="${POS_NAMES[pos]}">${POS_SHORT[pos]}</span>` : ''}${badges ? `<span class="goals">${badges}</span>` : ''}</div>`;
}

// Saha yarısı: ceza sahasında kaleci, sonra kaleden orta çizgiye defans, orta saha, forvet hatları.
function halfHtml(mid, d, team) {
  const { gk, lines, shape } = lineup(d, team);
  const empty = shape.every(x => x === 0);
  const line = k => {
    const chips = lines[k].map(p => chipHtml(mid, p)).join('') || (empty && k === 'M' ? '<span class="empty-mini">Oyuncu yok</span>' : '');
    return `<div class="line${chips ? '' : ' is-empty'}" data-drop-team="${team}" data-drop-pos="${k}" data-id="${mid}" title="${LINE_NAMES[k]}">${chips}</div>`;
  };
  return `<div class="half ${team.toLowerCase()}" data-drop-team="${team}" data-id="${mid}">
    <div class="box">${gk ? chipHtml(mid, gk) : '<span class="gk-empty"><b>🧤</b>Kaleci yok</span>'}</div>
    ${LINES.map(line).join('')}
  </div>`;
}

function formationHtml(mid, d, team) {
  const { shape } = lineup(d, team);
  const n = shape.reduce((a, b) => a + b, 0);
  const presets = presetsFor(n);
  const current = shapeKey(shape);
  const isPreset = presets.some(s => shapeKey(s) === current);
  const options = isPreset ? presets : [...presets, shape];
  const title = `<span>${team} dizilişi</span>`;
  const cls = `formation ${team.toLowerCase()}`;
  if (options.length < 2) return `<div class="${cls}">${title}<b>${n ? shapeLabel(shape) : '—'}</b></div>`;
  return `<label class="${cls}">${title}<select data-formation="${team}" data-id="${mid}">${options.map(s => `<option value="${shapeKey(s)}"${shapeKey(s) === current ? ' selected' : ''}>${s === shape && !isPreset ? shapeKey(s) : shapeLabel(s)}</option>`).join('')}</select></label>`;
}

function pitchHtml(mid, d) {
  const bench = teamOf(d, 'bench');
  return `<div class="pitch">${halfHtml(mid, d, 'A')}${halfHtml(mid, d, 'B')}</div>
    <div class="formations">${formationHtml(mid, d, 'A')}${formationHtml(mid, d, 'B')}</div>
    <div class="bench-row" data-drop-team="bench" data-id="${mid}">
      <span class="label">Bekleyenler<b>${bench.length}</b></span>
      <div class="bench-list">${bench.map(p => chipHtml(mid, p)).join('')}</div>
    </div>
    ${reservesRowHtml(mid, d)}
    <p class="hint-line">Oyuncuya dokun: takımını ya da mevkisini değiştir, kaleci yap.</p>`;
}

function reservesRowHtml(mid, d) {
  const extra = reserves(d);
  if (!extra.length) return '';
  return `<div class="bench-row reserve-row" title="Kadrodan biri çıkarsa sıradaki yedek otomatik girer.">
      <span class="label">Yedekler<b>${extra.length}</b></span>
      <div class="bench-list">${extra.map((p, i) => chipHtml(mid, p, i + 1)).join('')}</div>
    </div>`;
}

function rosterHtml(mid, d) {
  const showPaid = d.price > 0;
  const cols = ['A', 'B', 'bench', 'reserve'].map(t => ({ t, people: orderedTeam(d, t) })).filter(c => c.t === 'A' || c.t === 'B' || c.people.length);
  const item = (p, t) => {
    const badges = statBadges(p);
    const paidBtn = showPaid && t !== 'reserve'
      ? `<button type="button" class="paid-btn" data-action="paid" data-id="${mid}" data-player="${esc(p.id)}" aria-pressed="${!!p.paid}">${p.paid ? '✓ Ödedi' : 'Ödemedi'}</button>`
      : '';
    const pos = offTeamPos(p);
    return `<li><div class="row"><span class="nm">${esc(p.name)}${p.goalkeeper ? ' 🧤' : ''}${pos ? ` <span class="pos-tag" title="${POS_NAMES[pos]}">${POS_SHORT[pos]}</span>` : ''}${badges ? ` ${badges}` : ''}</span>${paidBtn}</div></li>`;
  };
  return `<div class="roster">${cols.map(({ t, people }) => {
    const shape = t === 'A' || t === 'B' ? shapeLabel(lineup(d, t).shape) : '';
    return `<section class="roster-col ${{ A: 'a', B: 'b', reserve: 'reserve' }[t] || 'bench'}">
      <h4>${TEAMS[t].label}<span>${people.length}${shape ? ` · ${shape}` : ''}</span></h4>
      ${people.length ? `<ol>${people.map(p => item(p, t)).join('')}</ol>` : '<p class="muted">Henüz kimse yok</p>'}
    </section>`;
  }).join('')}</div>`;
}

// ---------- Pencereler ----------
// sourceId verilirse "Haftaya kopyala": aynı saha, saat ve bilgiler; tarih bir sonraki hafta
// (geçmiş bir maçtan kopyalanıyorsa gelecekteki ilk aynı gün).
function openNewMatch(sourceId) {
  const f = $('#matchForm');
  f.reset();
  const src = sourceId ? findMatch(sourceId) : null;
  const d = src ? state.unlocked.get(sourceId)?.data : null;
  state.copyFrom = src && d ? sourceId : null;
  const pad = n => String(n).padStart(2, '0');
  let dt;
  if (state.copyFrom) {
    dt = when(src);
    do dt.setDate(dt.getDate() + 7); while (dt.getTime() < Date.now());
    f.elements.place.value = src.place;
    f.elements.capacity.value = src.capacity;
    f.elements.price.value = d.price || 0;
    f.elements.notes.value = d.notes || '';
    f.elements.iban.value = d.iban ? groupIban(d.iban) : '';
    f.elements.ibanName.value = d.ibanName || '';
    f.elements.time.value = `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  } else {
    dt = new Date(Date.now() + 864e5);
    f.elements.time.value = '21:00';
  }
  f.elements.date.value = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  const n = d ? roster(d).length : 0;
  $('#prioritySection').hidden = !(state.copyFrom && n);
  $('#priorityCount').textContent = `${n} kişi`;
  $('#matchDialog .modal-head h2').textContent = state.copyFrom ? 'Haftaya kopyala' : 'Yeni maç';
  openDialog('matchDialog');
}

function openUnlock(id) {
  state.pendingId = id;
  const m = findMatch(id);
  const dt = m && when(m);
  $('#unlockInfo').textContent = m ? `${m.place}, ${longDay(dt)} ${clock(dt)}` : '';
  $('#unlockForm').reset();
  openDialog('unlockDialog');
}

function openJoin(id) {
  state.pendingId = id;
  const m = findMatch(id);
  const d = state.unlocked.get(id).data;
  const full = roster(d).length >= m.capacity;
  const priority = priorityActive(d);
  const info = [];
  if (priority) info.push(`Şu an sadece geçen haftanın kadrosu yazılabiliyor. Herkese açılış: ${priorityUntil(d)}.`);
  if (full) info.push('Kadro dolu. Yedek listesine yazılırsın; kadrodan biri çıkarsa sıradaki yedek otomatik girer.');
  $('#joinInfo').textContent = info.join(' ') || m.place;
  const waiting = priority ? priorityWaiting(d) : [];
  $('#priorityPick').hidden = !waiting.length;
  $('#priorityPick .pick-list').innerHTML = waiting.map(pp => `<button type="button" class="pick-chip" data-name="${esc(pp.name)}" data-pos="${lastPos(pp)}">${pp.goalkeeper ? '🧤 ' : ''}${esc(pp.name)}</button>`).join('');
  $('#joinForm').reset();
  $('#joinForm button[type=submit]').textContent = full ? 'Yedeğe yazıl' : 'Kadroya yazıl';
  openDialog('joinDialog');
}

function openResult(id) {
  const d = state.unlocked.get(id)?.data;
  if (!d) return;
  state.pendingId = id;
  const f = $('#resultForm');
  f.elements.scoreA.value = d.result ? d.result.A : '';
  f.elements.scoreB.value = d.result ? d.result.B : '';
  f.elements.video.value = d.video || '';
  // Her satırda üç sayaç var; sekmeye göre biri görünür.
  const stepper = (p, s) => `<div class="stepper" data-stat="${s.key}">
        <button type="button" data-step="-1" aria-label="${esc(p.name)} ${s.label}: azalt">−</button>
        <input type="number" min="0" max="99" inputmode="numeric" data-player="${esc(p.id)}" data-stat="${s.key}" value="${statOf(p, s.key)}" aria-label="${esc(p.name)} ${s.label}">
        <button type="button" data-step="1" aria-label="${esc(p.name)} ${s.label}: artır">+</button>
      </div>`;
  const rows = ['A', 'B'].flatMap(t => orderedTeam(d, t).map(p => `<div class="goal-row ${t.toLowerCase()}">
      <span class="nm">${p.goalkeeper ? '🧤 ' : ''}${esc(p.name)}<small class="row-stats"></small></span>
      ${STATS.map(s => stepper(p, s)).join('')}
    </div>`));
  $('#goalList').innerHTML = rows.length ? rows.join('') : '<p class="small muted">Takımlarda oyuncu yok.</p>';
  showStat('goals');
  openDialog('resultDialog');
}

function openEdit(id) {
  const d = state.unlocked.get(id)?.data;
  if (!d) return;
  state.pendingId = id;
  const f = $('#editForm');
  const m = findMatch(id);
  f.elements.place.value = m.place;
  f.elements.date.value = m.dateTime.slice(0, 10);
  f.elements.time.value = m.dateTime.slice(11, 16);
  f.elements.capacity.value = m.capacity;
  f.elements.notes.value = d.notes || '';
  f.elements.price.value = d.price || 0;
  f.elements.iban.value = d.iban ? groupIban(d.iban) : '';
  f.elements.ibanName.value = d.ibanName || '';
  openDialog('editDialog');
}

function openPlayer(mid, pid) {
  const p = state.unlocked.get(mid)?.data.players.find(x => x.id === pid);
  if (!p) return;
  state.sheet = { mid, pid };
  $('#playerName').textContent = p.name;
  const d = state.unlocked.get(mid).data;
  const isReserve = p.team === 'reserve';
  $('#gkToggle').checked = !!p.goalkeeper;
  $('#gkHint').hidden = p.team !== 'A' && p.team !== 'B';
  $('#paidToggle').checked = !!p.paid;
  $('#paidWrap').hidden = isReserve || !(d.price > 0);
  $('#reserveHint').hidden = !isReserve;
  if (isReserve) $('#reserveHint').textContent = `Yedek listesinde ${reserves(d).indexOf(p) + 1}. sırada. Kadroda yer açılınca otomatik girer.`;
  $$('#playerDialog [data-team]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.team === p.team)));
  $('#posWrap').hidden = !!p.goalkeeper;
  if (!p.goalkeeper) $$('#posWrap [data-pos]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.pos === posOf(p))));
  openDialog('playerDialog');
}

const actions = {
  new: () => openNewMatch(),
  copyWeek: id => openNewMatch(id),
  openNow: id => run(async () => {
    await save(id, d => { delete d.priority; });
    toast('Kayıt herkese açıldı.');
  }),
  reload: () => loadMatches(),
  unlock: id => openUnlock(id),
  join: id => openJoin(id),
  edit: id => openEdit(id),
  result: id => openResult(id),
  arrange: id => run(async () => {
    let extraKeepers = [];
    await save(id, d => { extraKeepers = arrangeTeams(d); });
    const d = state.unlocked.get(id).data;
    const shape = t => shapeLabel(lineup(d, t).shape);
    toast(`Takımlar dizildi: A ${teamOf(d, 'A').length}${shape('A') ? ` (${shape('A')})` : ''}, B ${teamOf(d, 'B').length}${shape('B') ? ` (${shape('B')})` : ''}.${extraKeepers.length ? ` Fazla kaleci bekleyenlerde: ${extraKeepers.join(', ')}.` : ''}`);
  }),
  player: (id, el) => openPlayer(id, el.dataset.player),
  paid: (id, el) => run(() => setPaid(id, el.dataset.player, el.getAttribute('aria-pressed') !== 'true')),
  view: (id, el) => { state.views.set(id, el.dataset.view); render(); },
  next: id => {
    const m = findMatch(id);
    if (!m) return;
    if (state.tab !== 'upcoming') { state.tab = 'upcoming'; render(); }
    document.getElementById(`mac-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (!state.unlocked.has(id)) openUnlock(id);
  },
  iban: async id => {
    try {
      await copyText(state.unlocked.get(id).data.iban);
      toast('IBAN kopyalandı.');
    } catch (err) { toast(err.message, 'error'); }
  },
  copy: async id => {
    try {
      await copyText(whatsappText(findMatch(id), state.unlocked.get(id).data));
      toast('Liste kopyalandı. WhatsApp grubuna yapıştırabilirsin.');
    } catch (err) { toast(err.message, 'error'); }
  },
  share: async id => {
    const url = `${location.origin}${location.pathname}#mac=${id}`;
    try {
      if (navigator.share) { await navigator.share({ title: 'Halı saha maçı', url }); return; }
      await copyText(url);
      toast('Bağlantı kopyalandı. Şifreyi ayrıca paylaş.');
    } catch (err) { if (err.name !== 'AbortError') toast(err.message, 'error'); }
  }
};

document.addEventListener('click', e => {
  const el = e.target.closest('[data-action]');
  if (!el || el.closest('dialog') || state.busy) return;
  actions[el.dataset.action]?.(el.dataset.id, el);
});

document.addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.chip[role="button"]')) {
    e.preventDefault();
    e.target.click();
  }
});

$$('[data-close]').forEach(b => b.addEventListener('click', () => closeDialog(b.dataset.close)));
$$('dialog').forEach(d => d.addEventListener('click', e => { if (e.target === d && !state.busy) d.close(); }));
$$('.tab').forEach(b => b.addEventListener('click', () => { state.tab = b.dataset.tab; render(); }));

$('#matchForm').addEventListener('submit', e => {
  e.preventDefault();
  const v = Object.fromEntries(new FormData(e.currentTarget));
  if (v.password !== v.confirm) { showError('Şifreler aynı değil.'); return; }
  let bank;
  try { bank = readIban(e.currentTarget); } catch (err) { showError(err.message); return; }
  run(async () => {
    const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
    const derived = await derive(v.password, salt);
    const data = { price: Number(v.price), notes: v.notes.trim(), players: [] };
    applyIban(data, bank);
    const source = state.copyFrom ? state.unlocked.get(state.copyFrom)?.data : null;
    if (source && v.priority && roster(source).length) {
      data.priority = {
        until: new Date(Date.now() + Number(v.priorityHours) * 36e5).toISOString(),
        players: roster(source).map(p => ({ name: p.name, ...(p.goalkeeper ? { goalkeeper: true } : LINES.includes(p.pos) ? { pos: p.pos } : {}) }))
      };
    }
    const payload = await encryptData(data, derived.key);
    const res = await request('/matches', { method: 'POST', body: JSON.stringify({ place: v.place.trim(), dateTime: `${v.date}T${v.time}:00`, capacity: Number(v.capacity), salt, verifier: derived.verifier, payload, createCode: v.createCode || '' }) });
    closeDialog('matchDialog');
    await loadMatches();
    state.unlocked.set(res.id, { data, key: derived.key, proof: derived.proof, revision: res.revision });
    state.tab = 'upcoming';
    location.hash = `mac=${res.id}`;
    render();
    toast(data.priority
      ? `Maç oluşturuldu. Önce geçen haftanın kadrosu yazılabilir; herkese açılış: ${priorityUntil(data)}.`
      : 'Maç oluşturuldu. Bağlantıyı gruba atabilirsin.');
    state.copyFrom = null;
  });
});

$('#unlockForm').addEventListener('submit', e => {
  e.preventDefault();
  const password = e.currentTarget.elements.password.value;
  run(async () => {
    await unlock(state.pendingId, password);
    closeDialog('unlockDialog');
  });
});

$('#joinForm').addEventListener('submit', e => {
  e.preventDefault();
  const f = e.currentTarget;
  run(async () => {
    const { team, place } = await addPlayer(state.pendingId, f.elements.name.value.trim(), f.elements.pos.value);
    closeDialog('joinDialog');
    if (team === 'reserve') toast(`Yedeğe yazıldın, ${place}. sıradasın.`);
    else toast(team === 'bench' ? 'Kadroya yazıldın.' : `Kadroya yazıldın, ${TEAMS[team].label} kalesindesin.`);
  });
});

// Öncelik listesinden ada dokununca isim ve geçen haftaki mevki doldurulur.
$('#priorityPick').addEventListener('click', e => {
  const b = e.target.closest('.pick-chip');
  if (!b) return;
  const f = $('#joinForm');
  f.elements.name.value = b.dataset.name;
  const radio = f.querySelector(`input[name=pos][value="${b.dataset.pos}"]`);
  if (radio) radio.checked = true;
  $$('#priorityPick .pick-chip').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
});

$('#editForm').addEventListener('submit', e => {
  e.preventDefault();
  const f = e.currentTarget;
  const id = state.pendingId;
  const notes = f.elements.notes.value.trim();
  const price = Number(f.elements.price.value);
  const old = findMatch(id);
  const meta = { place: f.elements.place.value.trim(), dateTime: `${f.elements.date.value}T${f.elements.time.value}:00`, capacity: Number(f.elements.capacity.value) };
  const metaChanged = meta.place !== old.place || meta.dateTime !== old.dateTime || meta.capacity !== old.capacity;
  const inRoster = roster(state.unlocked.get(id).data).length;
  if (meta.capacity < inRoster) { showError(`Kadroda ${inRoster} kişi var; kişi sayısı bundan az olamaz.`); return; }
  let bank;
  try { bank = readIban(f); } catch (err) { showError(err.message); return; }
  run(async () => {
    const { promoted } = await save(id, d => { d.notes = notes; d.price = price; applyIban(d, bank); }, metaChanged ? meta : undefined);
    closeDialog('editDialog');
    toast(`Maç bilgileri kaydedildi.${promoted.length ? ` ${promoted.join(', ')} yedekten kadroya girdi.` : ''}`);
  });
});

$('#paidToggle').addEventListener('change', e => {
  const { mid, pid } = state.sheet;
  const on = e.target.checked;
  run(async () => {
    const name = await setPaid(mid, pid, on);
    closeDialog('playerDialog');
    toast(on ? `${name} ödedi.` : `${name} ödemedi olarak işaretlendi.`);
  }, () => { e.target.checked = !on; });
});

// Sonuç penceresinde Gol / Asist / Kendi kalesine sekmesi. Satırda diğer sekmelerin sayıları küçük yazılır
// (örn. asist girerken kimin gol attığı görünsün).
function showStat(key) {
  const list = $('#goalList');
  list.dataset.active = key;
  $$('#statPick [data-stat]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.stat === key)));
  refreshRowStats();
}

function refreshRowStats() {
  const active = $('#goalList').dataset.active;
  $$('#goalList .goal-row').forEach(row => {
    row.querySelector('.row-stats').textContent = STATS.filter(s => s.key !== active).map(s => {
      const n = parseInt(row.querySelector(`input[data-stat="${s.key}"]`).value, 10) || 0;
      return n ? `${s.icon}${n > 1 ? n : ''}` : '';
    }).filter(Boolean).join(' ');
  });
}

$('#statPick').addEventListener('click', e => {
  const b = e.target.closest('button[data-stat]');
  if (b) showStat(b.dataset.stat);
});

$('#goalList').addEventListener('click', e => {
  const b = e.target.closest('button[data-step]');
  if (!b) return;
  const input = b.parentElement.querySelector('input');
  input.value = Math.min(99, Math.max(0, (parseInt(input.value, 10) || 0) + Number(b.dataset.step)));
});

$('#resultForm').addEventListener('submit', e => {
  e.preventDefault();
  const f = e.currentTarget;
  const a = f.elements.scoreA.value.trim();
  const b = f.elements.scoreB.value.trim();
  const video = f.elements.video.value.trim();
  if ((a === '') !== (b === '')) { showError('İki takımın skorunu da gir ya da ikisini de boş bırak.'); return; }
  if (video && !isHttpUrl(video)) { showError('Video bağlantısı https:// ile başlamalı.'); return; }
  const counts = $$('#goalList input[data-stat]').map(i => ({ pid: i.dataset.player, key: i.dataset.stat, n: Math.min(99, Math.max(0, parseInt(i.value, 10) || 0)) }));
  run(async () => {
    await save(state.pendingId, d => {
      if (a === '') delete d.result; else d.result = { A: Number(a), B: Number(b) };
      if (video) d.video = video; else delete d.video;
      for (const { pid, key, n } of counts) {
        const p = d.players.find(x => x.id === pid);
        if (!p) continue;
        if (n) p[key] = n; else delete p[key];
      }
    });
    closeDialog('resultDialog');
    toast('Maç sonucu kaydedildi.');
  });
});

$('#gkToggle').addEventListener('change', e => {
  const { mid, pid } = state.sheet;
  const on = e.target.checked;
  run(async () => {
    const { moved, name } = await setGoalkeeper(mid, pid, on);
    closeDialog('playerDialog');
    toast(`${name} ${on ? 'kaleci oldu' : 'artık kaleci değil'}${moved ? ', bekleyenlere alındı' : ''}.`);
  }, () => { e.target.checked = !on; });
});

$$('#playerDialog [data-team]').forEach(b => b.addEventListener('click', () => {
  const { mid, pid } = state.sheet;
  if (b.getAttribute('aria-pressed') === 'true') { closeDialog('playerDialog'); return; }
  run(async () => {
    await movePlayer(mid, pid, b.dataset.team);
    closeDialog('playerDialog');
  });
}));

$$('#playerDialog [data-pos]').forEach(b => b.addEventListener('click', () => {
  const { mid, pid } = state.sheet;
  if (b.getAttribute('aria-pressed') === 'true') { closeDialog('playerDialog'); return; }
  run(async () => {
    await save(mid, d => {
      const p = d.players.find(x => x.id === pid);
      if (!p) throw Error('Oyuncu bulunamadı.');
      if (LINES.includes(b.dataset.pos)) p.pos = b.dataset.pos; else delete p.pos;
    });
    closeDialog('playerDialog');
  });
}));

$('#removePlayer').addEventListener('click', () => {
  const { mid, pid } = state.sheet;
  if (!confirm(`${$('#playerName').textContent} kadrodan çıkarılsın mı?`)) return;
  run(async () => {
    const { promoted } = await removePlayer(mid, pid);
    closeDialog('playerDialog');
    if (promoted.length) toast(`${promoted.join(', ')} yedekten kadroya girdi.`);
  });
});

$('#refreshButton').addEventListener('click', () => run(async () => {
  await refreshUnlocked();
  await loadMatches();
}));

// ---------- Sürükle bırak (masaüstü) ----------
let dragging = null;
const clearDrag = () => $$('.drag-over').forEach(x => x.classList.remove('drag-over'));
const list = $('#matchList');
list.addEventListener('dragstart', e => {
  const chip = e.target.closest('.chip[draggable]');
  if (!chip) return;
  dragging = { id: chip.dataset.id, player: chip.dataset.player };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', chip.textContent);
});
list.addEventListener('dragover', e => {
  const zone = e.target.closest('[data-drop-team]');
  if (!zone || !dragging) return;
  e.preventDefault();
  if (!zone.classList.contains('drag-over')) { clearDrag(); zone.classList.add('drag-over'); }
});
list.addEventListener('dragend', () => { dragging = null; clearDrag(); });
list.addEventListener('drop', e => {
  const zone = e.target.closest('[data-drop-team]');
  if (!zone || !dragging) return;
  e.preventDefault();
  clearDrag();
  const d = dragging;
  dragging = null;
  if (d.id !== zone.dataset.id) return;
  const data = state.unlocked.get(d.id)?.data;
  const p = data?.players.find(x => x.id === d.player);
  if (!p) return;
  const { dropTeam: team, dropPos: pos } = zone.dataset;
  if (p.team === team) {
    // Aynı takım içinde sadece başka bir hatta bırakılırsa mevki değişir.
    if (!pos || p.goalkeeper || team === 'bench') return;
    if (lineup(data, team).lines[pos].includes(p)) return;
  }
  run(() => movePlayer(d.id, d.player, team, p.goalkeeper ? undefined : pos));
});

list.addEventListener('change', e => {
  const select = e.target.closest('select[data-formation]');
  if (!select) return;
  const shape = select.value.split('-').map(Number);
  run(() => applyFormation(select.dataset.id, select.dataset.formation, shape), () => render());
});

// ---------- Başlangıç ----------
(async () => {
  await loadMatches();
  const id = location.hash.match(/^#mac=([a-f0-9-]{36})$/)?.[1];
  const m = id && findMatch(id);
  if (m && !state.unlocked.has(id)) {
    if (isPast(m)) { state.tab = 'past'; render(); }
    openUnlock(id);
  }
})();

// Başkasının kaydı elle yenilemeden görünsün diye 30 sn'de bir sessizce güncellenir.
setInterval(async () => {
  if (!API || state.busy || dragging || document.visibilityState === 'hidden' || $$('dialog').some(d => d.open) || document.activeElement?.matches('#matchList select')) return;
  try {
    const summaries = await request('/matches');
    state.matches = summaries.matches || [];
    await refreshUnlocked();
    render();
  } catch { /* son görüntü kalsın; hata elle yenilemede gösterilir */ }
}, 30000);
