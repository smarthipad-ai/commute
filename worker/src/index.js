const API = "https://www.rmv.de/hapi", LATE = 5, AHEAD = 60, MIN = 60000, HOUR = 3600000, DAY = 86400000;
const STEPS = [LATE, 10, 20, 30], CLEAR = 2, OUTAGE = 2, PER = 1;  // RMV pages per sub-call; ~3 ms CPU each
const DEF = { AM_FROM: "07:00", AM_TO: "09:00", PM_FROM: "15:00", PM_TO: "17:30", BRIEF_LEAVE: "07:30" };
let env = {};
const E = k => env[k] || DEF[k];

// all times are Berlin wall-clock ms stored as if UTC, matching RMV's local date/time strings.
// EU summer time by hand: Intl with a time zone costs tens of ms of CPU on a fresh isolate (free plan allows 10)
const lastSun = (y, m) => { const d = new Date(Date.UTC(y, m + 1, 0)); return d.getTime() - d.getUTCDay() * DAY; };
const now = (at = Date.now()) => {
  const y = new Date(at).getUTCFullYear(), dst = at >= lastSun(y, 2) + HOUR && at < lastSun(y, 9) + HOUR;
  return at + (dst ? 2 : 1) * HOUR;
};
const iso = t => new Date(t).toISOString();
const T = t => iso(t).slice(11, 16), ymd = t => iso(t).slice(0, 10);
const hm = (t, x) => t - t % DAY + (+x.slice(0, 2) * 60 + +x.slice(3, 5)) * MIN;
const wd = t => (new Date(t).getUTCDay() + 6) % 7;
const hourOf = t => new Date(t).getUTCHours();
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, g = Math.floor((8 * b + 13) / 25);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 19 * l) / 433), n = Math.floor((h + l - 7 * m + 90) / 25);
  return Date.UTC(y, n - 1, (h + l - 7 * m + 33 * n + 19) % 32);
}

function holiday(t) {
  const y = new Date(t).getUTCFullYear(), e = easter(y), f = (m, d) => ymd(Date.UTC(y, m - 1, d)), o = n => ymd(e + n * DAY);
  return { [f(1, 1)]: "New Year", [o(-2)]: "Good Friday", [o(1)]: "Easter Monday", [f(5, 1)]: "Labour Day", [o(39)]: "Ascension",
    [o(50)]: "Whit Monday", [o(60)]: "Corpus Christi", [f(10, 3)]: "German Unity Day", [f(12, 25)]: "Christmas", [f(12, 26)]: "Boxing Day" }[ymd(t)];
}

async function get(url, tries = 3, init = {}) {
  for (let n = 0; ; n++) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
      if (r.ok) return r;
      if ((r.status < 500 && r.status !== 429) || n === tries - 1) throw new Error(`HTTP ${r.status} from ${new URL(url).host}`);
    } catch (e) {
      if (e.message.startsWith("HTTP 4") || n === tries - 1) throw e;
    }
    await sleep(3000 * 3 ** n);
  }
}

const hapi = async (ep, p) => (await get(`${API}/${ep}?` + new URLSearchParams({ accessId: env.RMV_KEY, format: "json", ...p }))).json();

const places = {};
async function place(k) {
  const v = env[k];
  if (places[v]) return places[v];
  const m = v.match(/^\s*(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)\s*$/);
  if (m) return places[v] = { CoordLat: (+m[1]).toFixed(6), CoordLong: (+m[2]).toFixed(6) };
  const c = await env.KV.get("place:" + k, "json");
  if (c?.v === v) return places[v] = c.p;
  const x = (await hapi("location.name", { input: v, type: "ALL", maxNo: 1 })).stopLocationOrCoordLocation?.[0];
  const p = x?.StopLocation || x?.CoordLocation;
  if (!p) throw new Error("RMV found no location for an address");
  await env.KV.put("place:" + k, JSON.stringify({ v, p: { Id: p.id } }), { expirationTtl: 30 * 86400 });
  return places[v] = { Id: p.id };
}

const at = (ev, rt = true) => {
  const t = rt ? ev.rtTime : null, d = t ? ev.rtDate : null;
  return Date.parse(`${d || ev.date}T${t || ev.time}Z`);
};
const mins = s => { const m = (s || "").match(/^P(?:\d+D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:\d+S)?$/); return m ? (+m[1] || 0) * 60 + (+m[2] || 0) : 0; };

function kind(name) {
  const n = name.toUpperCase();
  for (const [k, p] of [["u", "U"], ["s", "S"], ["tram", "TRAM"], ["bus", "BUS"], ["rail", "R"]])
    if (new RegExp(`^${p}\\s?\\d`).test(n) || n.startsWith(p + " ")) return k;
  return n.includes("BUS") ? "bus" : "rail";
}

const spot = p => p.type === "ADR" ? "Pick-up point" : p.name;  // an on-demand ride can begin or end at the door, and this page is public

function model(t) {
  const legs = [], raw = t.LegList.Leg;
  for (const l of raw) {
    const o = l.Origin, d = l.Destination, base = { ride: true, frm: spot(o), to: spot(d), dep: at(o), pdep: at(o, false), arr: at(d), parr: at(d, false) };
    if (["TETA", "TAXI"].includes(l.type)) {
      const name = (l.name || "On-demand").split(/\s+/).filter(Boolean).join(" ");
      legs.push({ ...base, name, kind: "demand", dir: "", track: null, moved: false, cancelled: false, risk: false,
        notes: ["On-demand service: book it in the app"], demand: true });
    } else if (l.type === "JNY") {
      const name = (l.name || "").split(/\s+/).filter(Boolean).join(" ");
      const msgs = (l.Messages?.Message || []).map(m => (m.head || "").trim()).filter(Boolean);
      legs.push({ ...base, name, kind: kind(name), dir: l.direction || "", track: o.rtTrack || o.track,
        moved: !!(o.rtTrack && o.track && o.rtTrack !== o.track), cancelled: !!(l.cancelled || o.cancelled || d.cancelled),
        risk: l.reachable === false, notes: msgs });
    } else {
      const w = mins(l.duration) || Math.round((at(d, false) - at(o, false)) / MIN);
      if (w) legs.push({ ride: false, mins: w, to: d.name });
    }
  }
  const rides = legs.filter(l => l.ride);
  if (!rides.length) return null;
  const i0 = legs.findIndex(l => l.ride), i1 = legs.findLastIndex(l => l.ride);
  const w0 = legs.slice(0, i0).reduce((a, l) => a + l.mins, 0), w1 = legs.slice(i1 + 1).reduce((a, l) => a + l.mins, 0);
  for (const r of rides) r.delay = Math.round((r.dep - r.pdep) / MIN);
  const leave = Math.min(rides[0].pdep - w0 * MIN, at(raw[0].Origin, false));
  const arr = Math.max(rides.at(-1).arr + w1 * MIN, at(raw.at(-1).Destination));
  const issues = [];
  for (const r of rides) {
    if (r.cancelled) issues.push([r.name, r.pdep, "cancelled"]);
    else if (r.risk) issues.push([r.name, r.pdep, "connection at risk"]);
    else if (r.delay >= LATE) issues.push([r.name, r.pdep, `+${r.delay} min`]);
  }
  return { legs, rides, leave, arr, issues, demand: rides.some(r => r.demand) };
}

async function chunk(q) {
  const [a, b] = +q.back ? ["WORK_ADDR", "HOME_ADDR"] : ["HOME_ADDR", "WORK_ADDR"], lt = +q.lt;
  const [o, d] = await Promise.all([place(a), place(b)]);
  const t = +q.lf - 20 * MIN, p = { date: ymd(t), time: T(t), numF: 6, tariff: 0, poly: 0, passlist: 0, withFreq: 0, trainComposition: 0 };
  for (const [k, v] of Object.entries(o)) p["origin" + k] = v;
  for (const [k, v] of Object.entries(d)) p["dest" + k] = v;
  const ms = [];
  let ctx = q.ctx || null;
  for (let i = 0; i < +q.n; i++) {
    const r = await hapi("trip", ctx ? { ...p, context: ctx } : p), got = (r.Trip || []).map(model).filter(Boolean);
    ms.push(...got);
    ctx = r.scrF;
    if (!got.length || !ctx || Math.max(...got.map(m => m.leave)) > lt) return { ms, ctx: "" };
  }
  return { ms, ctx };
}

// RMV pages are fetched and parsed PER at a time in separate invocations through the SELF binding:
// parsing ~90 KB per page is what pushed single runs past the free plan's 10 ms CPU
async function getChunk(q) {
  if (!env.SELF) return chunk(q);
  const r = await env.SELF.fetch("https://self/_trip?" + new URLSearchParams(q), { headers: { "x-relay-key": env.RELAY_KEY } });
  if (!r.ok) throw new Error(`trip page: ${await r.text()}`);
  return r.json();
}

async function trips(back, lf, lt) {
  const out = [], seen = new Set();
  let ctx = "";
  for (let left = 5; left > 0; left -= PER) {
    const r = await getChunk({ back: +back, lf, lt, ctx, n: Math.min(PER, left) });
    for (const m of r.ms) {
      const key = [m.leave, m.arr, ...m.rides.map(x => x.name)].join("|");
      if (!seen.has(key) && lf <= m.leave && m.leave <= lt) { seen.add(key); out.push(m); }
    }
    if (!(ctx = r.ctx)) break;
  }
  const n = now();
  for (const m of out) Object.assign(m, { gone: m.leave < n, ok: !m.issues.length });
  out.sort((a, b) => a.leave - b.leave || a.arr - b.arr);
  const live = out.filter(m => !m.gone);
  const good = live.filter(m => m.ok && !m.demand).length ? live.filter(m => m.ok && !m.demand) : live.filter(m => m.ok);
  const rec = good[0] || null;
  for (const m of out) m.rec = m === rec;
  return [out, rec];
}

// from: search from an earlier time, so a watched trip stays in the list after you've left
async function snapshot(back, from) {
  const n = now(), lf = Math.min(from || n, n), [opts, rec] = await trips(back, lf, n + AHEAD * MIN);
  return { date: n, opts, rec, at: now(), lf, lt: n + AHEAD * MIN, route: back ? "Haus 21 → Home" : "Home → Haus 21" };
}

const short = n => n.replace(/^Frankfurt \(Main\)\s*-?\s*/, "");
const chip = r => `<span class="chip ${r.kind}">${esc(r.name)}</span>`;

function timeline(m) {
  return `<ol class="tl">` + m.legs.map(l => {
    if (!l.ride) return `<li class="walk"><span class="t"></span><span class="dot"></span><span class="w">Walk ${l.mins} min</span></li>`;
    const dep = l.delay > 0 ? `<s>${T(l.pdep)}</s> <b class="bad">${T(l.dep)}</b>` : T(l.dep);
    const arr = l.arr !== l.parr ? `<s>${T(l.parr)}</s> <b class="bad">${T(l.arr)}</b>` : T(l.arr);
    const tags = [];
    if (l.cancelled) tags.push('<em class="tag bad">Cancelled</em>');
    else if (l.delay > 0) tags.push(`<em class="tag ${l.delay >= LATE ? "bad" : "warn"}">+${l.delay} min</em>`);
    if (l.risk) tags.push('<em class="tag bad">Connection at risk</em>');
    if (l.track) tags.push(`<em class="tag ${l.moved ? "warn" : ""}">Platform ${esc(l.track)}${l.moved ? " (changed)" : ""}</em>`);
    const notes = l.notes.slice(0, 2).map(n => `<p class="note">${esc(n)}</p>`).join("");
    const dirn = l.dir ? ` <span class="dir">→ ${esc(short(l.dir))}</span>` : "";
    return `<li class="ride ${l.kind}"><span class="t">${dep}</span><span class="dot"></span>` +
      `<div>${chip(l)}${dirn}<div class="stop">${esc(short(l.frm))}</div><div class="tags">${tags.join("")}</div>${notes}</div></li>` +
      `<li class="ride ${l.kind} end"><span class="t">${arr}</span><span class="dot"></span><div class="stop">${esc(short(l.to))}</div></li>`;
  }).join("") + "</ol>";
}

function status(m) {
  if (m.gone) return '<span class="st mute">Gone</span>';
  if (m.issues.some(i => i[2] === "cancelled")) return '<span class="st bad">Cancelled</span>';
  if (m.issues.length) return `<span class="st bad">${esc(m.issues[0][2])}</span>`;
  return '<span class="st ok">On time</span>';
}

function card(m) {
  const dur = Math.round((m.arr - m.leave) / MIN);
  const cls = "card" + (m.rec ? " rec" : "") + (m.gone ? " gone" : "") + (m.ok ? "" : " issue");
  return `<details class="${cls}"${m.rec ? " open" : ""}><summary>${m.rec ? '<div class="pick">Leave by this one</div>' : ""}<div class="row">` +
    `<div class="times"><b>${T(m.leave)}</b><span class="arrow">→</span><b>${T(m.arr)}</b></div>${status(m)}</div>` +
    `<div class="row sub"><span class="chips">${m.rides.map(chip).join("")}</span><span>${dur} min</span></div></summary>${timeline(m)}</details>`;
}

function render(s) {
  const rec = s.rec, win = `${T(s.lf)}–${T(s.lt)}`;
  const hero = rec
    ? `<p class="eyebrow">Next clean trip · leave</p><h1>${T(rec.leave)}</h1><p class="lead">Arrive ${T(rec.arr)} · ${Math.round((rec.arr - rec.leave) / MIN)} min door to door</p>`
    : `<p class="eyebrow">Heads up</p><h1 class="bad">No clean option</h1><p class="lead">Nothing leaving ${win} gets you there without a problem. Check the list.</p>`;
  const cards = s.opts.map(card).join("") || '<p class="empty">RMV returned no connections.</p>';
  const dd = new Date(s.date), date = `${"Sun Mon Tue Wed Thu Fri Sat".split(" ")[dd.getUTCDay()]} ${iso(s.date).slice(8, 10)} ${"Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")[dd.getUTCMonth()]}`;
  const brief = (E("BRIEF_URL") ? `<br><a href="${esc(E("BRIEF_URL"))}">Morning brief →</a> · ` : "<br>") + '<a href="/stats">Delay history →</a>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="theme-color" content="#1b2433">
<noscript><meta http-equiv="refresh" content="120"></noscript><title>Commute</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,600;9..144,700&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>${CSS}</style></head><body>
<header class="top"><div>${hero}<p class="meta">${date} · ${s.route} · trips leaving ${win} · live RMV data as of ${T(s.at)}</p><button class="rb" id="rb" type="button">↻ Refresh now</button> <span class="rf" id="rf">updates every 2 min</span></div></header>
<main>${cards}
<footer>Tap a trip for every train, platform and walk. Times include walking from your door.${brief}</footer>
</main><script>
let n=120;const rf=document.getElementById('rf'),rb=document.getElementById('rb');
const go=f=>{rb.disabled=true;rb.textContent='↻ Refreshing…';location.replace(location.pathname+(f?'?fresh=1&v=':'?v=')+Date.now())};
rb.onclick=()=>go(1);setInterval(()=>{n--;rf.textContent=n>0?\`refreshing in \${n} s\`:'refreshing…';if(n<=0)go()},1000);
</script></body></html>`;
}

const CSS = `:root{--bg:#f2eee6;--card:#fffdf9;--ink:#1b1a17;--mute:#7a746a;--line:#ebe5d8;--soft:#f5f1e8;--ok:#15803d;--okb:#e3f5e8;--warn:#b45309;--warnb:#fdf0dc;--bad:#c62828;--badb:#fde9e7;--acc:#15803d;
--u:#1b64b0;--s:#2f8f3a;--bus:#8b3a8f;--tram:#c4322a;--rail:#6b6b6b;--shadow:0 1px 1px rgba(60,40,10,.04),0 12px 30px -16px rgba(60,40,10,.28)}
@media (prefers-color-scheme:dark){:root{--bg:#0d0e10;--card:#17181b;--ink:#f3f1ec;--mute:#9d988d;--line:#2a2b2f;--soft:#1f2024;--okb:#10301c;--ok:#4ade80;--warnb:#33260c;--warn:#fbbf24;--badb:#3a1512;--bad:#ff8a80;--acc:#4ade80;
--shadow:0 1px 0 rgba(255,255,255,.04),0 14px 34px -16px rgba(0,0,0,.7)}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.top{background:linear-gradient(160deg,#1b2433,#36506b 60%,#7c5a48);color:#fff;padding:26px 16px 46px}
.top>div{max-width:560px;margin:0 auto}
main{max-width:560px;margin:-28px auto 0;padding:0 14px 40px;position:relative}
.eyebrow{margin:0;font-size:12px;letter-spacing:.09em;text-transform:uppercase;opacity:.8}
h1{margin:4px 0 6px;font:700 64px/1 Fraunces,Georgia,serif;letter-spacing:-.02em;font-variant-numeric:tabular-nums;animation:up .7s cubic-bezier(.2,.8,.2,1) both}
h1.bad{color:#ffb4a8}@keyframes up{from{opacity:0;transform:translateY(10px)}}
.lead{margin:0 0 4px;font-size:17px}.meta{margin:6px 0 0;font-size:13px;opacity:.8}
.card{background:var(--card);border:1px solid var(--line);border-radius:20px;margin:0 0 12px;overflow:hidden;box-shadow:var(--shadow);animation:up .6s cubic-bezier(.2,.8,.2,1) both}
.card:nth-child(2){animation-delay:.06s}.card:nth-child(3){animation-delay:.12s}.card:nth-child(4){animation-delay:.18s}
.card.rec{box-shadow:inset 4px 0 0 var(--acc),var(--shadow)}.card.gone{opacity:.45}.card.issue{box-shadow:inset 4px 0 0 var(--bad),var(--shadow)}
summary{list-style:none;cursor:pointer;padding:15px 18px}summary::-webkit-details-marker{display:none}
.pick{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.07em;margin-bottom:6px;color:var(--ok)}
.row{display:flex;align-items:center;justify-content:space-between;gap:10px}.sub{margin-top:8px;color:var(--mute);font-size:13px}
.times{font:600 26px/1 Fraunces,Georgia,serif;font-variant-numeric:tabular-nums;display:flex;align-items:baseline;gap:8px}.arrow{color:var(--mute);font-size:18px}
.chips{display:flex;flex-wrap:wrap;gap:4px}
.chip{display:inline-block;color:#fff;font-weight:700;font-size:12px;padding:2px 8px;border-radius:6px;background:var(--rail)}
.chip.u{background:var(--u)}.chip.s{background:var(--s);border-radius:10px}.chip.bus{background:var(--bus)}.chip.tram{background:var(--tram)}.chip.demand{background:#0f766e}
.tl .demand .dot:after{background:#0f766e!important}
.st{font-size:12px;font-weight:700;padding:3px 10px;border-radius:99px;white-space:nowrap}
.st.ok{color:var(--ok);background:var(--okb)}.st.warn{color:var(--warn);background:var(--warnb)}.st.bad{color:var(--bad);background:var(--badb)}.st.mute{color:var(--mute)}
.tl{list-style:none;margin:0;padding:4px 18px 16px;border-top:1px solid var(--line)}
.tl li{display:grid;grid-template-columns:62px 14px 1fr;gap:10px;position:relative;padding:8px 0 0}
.tl .t{text-align:right;font-variant-numeric:tabular-nums;font-weight:600}.tl s{color:var(--mute);font-weight:400;font-size:12px}
.tl .dot{position:relative}.tl .dot:before{content:"";position:absolute;left:3px;top:6px;width:8px;height:8px;border-radius:50%;background:var(--ink)}
.tl .ride:not(.end) .dot:after{content:"";position:absolute;left:6px;top:14px;bottom:-14px;width:3px;background:var(--rail)}
.tl .u .dot:after{background:var(--u)!important}.tl .s .dot:after{background:var(--s)!important}.tl .bus .dot:after{background:var(--bus)!important}.tl .tram .dot:after{background:var(--tram)!important}
.tl .walk .dot:before{background:none;border-left:2px dotted var(--mute);border-radius:0;width:0;height:20px;left:6px;top:0}
.tl .walk .w{color:var(--mute);font-size:13px}
.stop{font-weight:600;margin-top:2px}.dir{color:var(--mute);font-size:13px}
.tags{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}.tag{font-style:normal;font-size:12px;padding:1px 7px;border-radius:6px;background:var(--soft);color:var(--mute)}
.tag.warn{background:var(--warnb);color:var(--warn)}.tag.bad{background:var(--badb);color:var(--bad)}b.bad{color:var(--bad)}
.note{margin:6px 0 0;font-size:13px;color:var(--warn)}.empty,footer{color:var(--mute);font-size:12.5px}footer{margin:22px 4px 0;text-align:center}footer a{color:inherit}
.rf,.rb{display:inline-block;margin-top:10px;padding:4px 10px;border-radius:99px;background:rgba(255,255,255,.14);font-size:12px}
.rb{border:0;color:inherit;font:600 13px Inter,system-ui,sans-serif;padding:7px 14px;background:rgba(255,255,255,.24);cursor:pointer;margin-right:4px}.rb:active{transform:scale(.97)}.rb:disabled{opacity:.7}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}`;

// the next trips for another Worker of the user, over a service binding. Only what / shows too: never pass legs on whole, a walk's "to" is a street address
function live(s) {
  const next = s.opts.filter(m => !m.gone), list = next.slice(0, 4);
  if (s.rec && !list.includes(s.rec)) list.push(s.rec);
  return { at: T(s.at), trips: list.map(m => ({ leave: T(m.leave), arr: T(m.arr), mins: Math.round((m.arr - m.leave) / MIN), ok: m.ok, rec: m.rec,
    say: m.issues.some(i => i[2] === "cancelled") ? "Cancelled" : m.issues.length ? m.issues[0][2][0].toUpperCase() + m.issues[0][2].slice(1) : "On time",
    rides: m.rides.map(r => ({ name: r.name, kind: r.kind, from: short(r.frm), to: short(r.to), dep: T(r.dep), arr: T(r.arr), delay: r.delay, bad: r.cancelled || r.risk || r.delay >= LATE,
      info: [r.cancelled && "Cancelled", !r.cancelled && r.delay > 0 && `+${r.delay} min, planned ${T(r.pdep)}`, r.risk && "Connection at risk", r.track && `Platform ${r.track}${r.moved ? " (changed)" : ""}`, ...r.notes.slice(0, 2)].filter(Boolean).join(". ") })) })) };
}

const link = () => E("PAGE_URL") && `${E("PAGE_URL")}?v=${iso(now()).slice(0, 16).replace(/\D/g, "")}`;

async function send(msg) {
  console.log(msg.title + "\n" + msg.message);
  if (env.NTFY_TOPIC)
    await get("https://ntfy.sh", 5, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ topic: env.NTFY_TOPIC, ...msg }) });
}

function headline(nw) {
  const top = new Map();
  for (const [n, t, w] of nw.map(k => JSON.parse(k)).sort((a, b) => a[1] - b[1] || (typeof a[2] === "number" ? a[2] : 999) - (typeof b[2] === "number" ? b[2] : 999)))
    top.set(JSON.stringify([n, t]), [n, t, w]);
  return [...top.values()].map(([n, t, w]) => `${n} ${T(t)} ` + (typeof w === "number" ? `${w}+ min late` : w)).join(", ");
}

function notify(s, nw = [], cleared = [], back = false, acts = []) {
  const rec = s.rec, url = link();
  let title = nw.length ? "⚠ " + headline(nw)
    : cleared.length ? "✅ " + cleared.map(k => JSON.parse(k)).sort((a, b) => a[1] - b[1]).map(([n, t]) => `${n} ${T(t)}`).join(", ") + " back to normal"
    : rec ? `${s.route}: leave ${T(rec.leave)} → arrive ${T(rec.arr)}` : `${s.route}: no clean trip in the next hour`;
  if (back) title = "RMV is back · " + title;
  const lines = s.opts.filter(m => !m.gone).slice(0, 4).map(m =>
    `${T(m.leave)} → ${T(m.arr)} · ${m.rides.map(r => r.name).join(" ")} ${m.ok ? "✓" : "⚠ " + m.issues[0][0] + " " + m.issues[0][2]}`);
  return send({ title, message: lines.join("\n") || "No connections.", priority: nw.length ? 4 : cleared.length ? 2 : 3,
    tags: [nw.length ? "warning" : cleared.length || back ? "white_check_mark" : "train"],
    ...(url && { click: url }), actions: acts.length ? acts : url ? [{ action: "view", label: "Details", url }] : [] });
}

function goPing(s, go, acts = []) {
  const skipped = s.opts.filter(m => !m.gone && m.leave < go.leave && m.issues.length);
  const lines = [go.rides.map(r => `${r.name} ${T(r.dep)}` + (r.track ? ` pl. ${r.track}` : "")).join(" · "),
    ...skipped.slice(0, 2).map(m => `Skipping ${T(m.leave)}: ${m.issues[0][0]} ${m.issues[0][2]}`)];
  return send({ title: `🚶 Time to go: leave ${T(go.leave)} → arrive ${T(go.arr)}`, message: lines.join("\n"), priority: 4, tags: ["walking"],
    ...(link() && { click: link() }), actions: acts });
}

const outage = last => send({ title: "⚠ RMV is down: no live train data", priority: 3, tags: ["warning"],
  message: (last ? `Last good check ${T(last)}. ` : "") + "Delay alerts and the time-to-go ping are paused until it's back; check the RMV app." });

// one item per delay step reached, so +6 → +11 pings again but +11 → +8 → +11 doesn't
const sig = s => [...new Set(s.opts.filter(m => !m.gone).flatMap(m => m.issues.flatMap(([n, t, w]) =>
  w[0] === "+" ? STEPS.filter(x => x <= parseInt(w.slice(1))).map(x => JSON.stringify([n, t, x])) : [JSON.stringify([n, t, w])])))];
const ride = k => JSON.stringify(JSON.parse(k).slice(0, 2));
// recovery needs the ride itself shown on time: trips drop out of RMV's list without notice
const fine = s => new Set(s.opts.filter(m => !m.gone).flatMap(m => m.rides.filter(r => !r.cancelled && !r.risk && r.delay <= CLEAR).map(r => JSON.stringify([r.name, r.pdep]))));

function session(n) {
  if (wd(n) > 4 || holiday(n)) return null;
  if (hm(n, E("AM_FROM")) <= n && n <= hm(n, E("AM_TO"))) return "am";
  if (hm(n, E("PM_FROM")) <= n && n <= hm(n, E("PM_TO"))) return "pm";
  return null;
}

// delay history in D1 (schema.sql): one row per ride per day; the last check before departure sets `delay`
const UPSERT = `INSERT INTO rides VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET delay = excluded.delay,
  worst = max(worst, excluded.worst), cancelled = max(cancelled, excluded.cancelled)
  WHERE delay != excluded.delay OR worst < excluded.worst OR cancelled < excluded.cancelled`;
async function log(s, w) {
  if (!env.DB) return;
  const rows = new Map();
  for (const r of s.opts.flatMap(m => m.rides)) if (!r.demand) {
    const d = r.cancelled ? 0 : Math.max(r.delay, 0);
    rows.set([r.name, r.frm, r.pdep].join("|"), [ymd(r.pdep), w, r.name, short(r.frm), T(r.pdep), d, d, +r.cancelled]);
  }
  if (rows.size) { const q = env.DB.prepare(UPSERT); await env.DB.batch([...rows.values()].map(v => q.bind(...v))); }
}

const stats = async (from, to = "9999") => (await env.DB.prepare(`SELECT dir, line, stop, plan, COUNT(*) days,
  SUM(cancelled = 0 AND delay >= ${LATE}) late, SUM(cancelled) canc, AVG(CASE WHEN cancelled = 0 THEN delay END) avg,
  AVG(CASE WHEN cancelled = 0 AND delay >= ${LATE} THEN delay END) when_late, MAX(worst) worst
  FROM rides WHERE day >= ? AND day <= ? GROUP BY dir, line, stop, plan ORDER BY dir, plan, line`).bind(from, to).all()).results;
const bad = r => r.late + r.canc;
const says = r => `${r.line} ${r.plan} from ${r.stop}: ` + [r.late && `late ${r.late}`, r.canc && `cancelled ${r.canc}`].filter(Boolean).join(", ") +
  ` of ${r.days} days` + (r.late ? `, +${Math.round(r.when_late)} min when late` : "");

// Friday after the evening session: what went wrong this week, worst rides first
async function weekly(n) {
  const key = `wk:${ymd(n)}`;
  if (!env.DB || await env.KV.get(key)) return;
  const done = () => env.KV.put(key, "1", { expirationTtl: 2 * DAY / 1000 });
  const rs = (await stats(ymd(n - wd(n) * DAY), ymd(n))).filter(r => r.days >= 2);
  if (!rs.length) return done();
  const worst = rs.filter(bad).sort((a, b) => bad(b) / b.days - bad(a) / a.days || b.days - a.days).slice(0, 4);
  const sum = (dir, k) => rs.filter(r => r.dir === dir).reduce((a, r) => a + r[k], 0);
  const url = E("PAGE_URL") && E("PAGE_URL") + "stats";
  const all = rs.reduce((a, r) => a + r.days, 0), late = rs.reduce((a, r) => a + bad(r), 0);
  await send({ title: late ? `📊 Commute week: ${late} of ${all} rides late or cancelled` : `📊 Commute week: all ${all} rides on time`,
    message: [`Mornings: ${sum("am", "late") + sum("am", "canc")} late or cancelled of ${sum("am", "days")} rides seen`,
      `Evenings: ${sum("pm", "late") + sum("pm", "canc")} of ${sum("pm", "days")}`, ...worst.map(says)].join("\n"),
    priority: 2, tags: ["bar_chart"], ...(url && { click: url }) });
  await done();
}

function statsPage(rs, days) {
  const share = r => (r.late + r.canc) / r.days, cls = r => r.days < 3 ? "" : share(r) >= .4 ? "bad" : share(r) <= .1 ? "ok" : "warn";
  const sec = (dir, name) => {
    const x = rs.filter(r => r.dir === dir);
    if (!x.length) return "";
    const tips = x.filter(r => r.days >= 3 && share(r) >= .4).map(r => `<li>${esc(says(r))}</li>`).join("");
    return `<h2>${name}</h2>${tips ? `<ul class="tips">${tips}</ul>` : ""}<table><tr><th>Planned</th><th>Line</th><th>From</th><th>Late</th><th>Avg</th><th>Worst</th></tr>` +
      x.map(r => `<tr class="${cls(r)}"><td>${r.plan}</td><td>${esc(r.line)}</td><td>${esc(r.stop)}</td><td>${r.late + r.canc}/${r.days}${r.canc ? ` <small>(${r.canc}×✕)</small>` : ""}</td>` +
        `<td>${r.avg == null ? "–" : "+" + r.avg.toFixed(1)}</td><td>+${r.worst}</td></tr>`).join("") + "</table>";
  };
  const nav = [7, 28, 90].map(d => d === days ? `<b>${d} days</b>` : `<a href="?days=${d}">${d} days</a>`).join(" · ");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><title>Commute stats</title><style>${CSS}
h2{font:600 22px Fraunces,Georgia,serif;margin:24px 4px 8px}table{width:100%;border-collapse:collapse;background:var(--card);border-radius:16px;overflow:hidden;box-shadow:var(--shadow);font-size:13.5px}
th,td{padding:8px 10px;text-align:left;border-bottom:1px solid var(--line)}th{color:var(--mute);font-weight:600;font-size:12px}td:first-child{font-variant-numeric:tabular-nums;font-weight:600}
tr.bad td{color:var(--bad)}tr.ok td:first-child{color:var(--ok)}.tips{margin:0 4px 10px;padding-left:18px;color:var(--bad);font-size:13.5px}.nav{margin-top:8px}.nav a{color:inherit}</style></head><body>
<header class="top"><div><p class="eyebrow">Delay history · last ${days} days</p><h1>Commute stats</h1>
<p class="meta">Every ride the live check saw, with its delay just before it left. Late = +${LATE} min or more, or cancelled. Red rows are late on 40%+ of 3+ days.</p>
<p class="meta nav">${nav} · <a href="/">Live →</a></p></div></header><main>
${(sec("am", "Mornings · home → work") + sec("pm", "Evenings · work → home")) || '<p class="card empty" style="padding:16px 18px">No rides logged yet: data starts with the next live session.</p>'}
</main></body></html>`;
}

// ping buttons (ntfy "http" actions). Each URL is signed with RELAY_KEY for one action, day and session,
// so the key itself never goes to ntfy. Flags live in KV: `off:<date>` (whole day quiet), `x:<date>:<w>` ({ mute, track }).
let hkey = null;
async function sign(...v) {
  hkey ||= await crypto.subtle.importKey("raw", new TextEncoder().encode(env.RELAY_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const b = new Uint8Array(await crypto.subtle.sign("HMAC", hkey, new TextEncoder().encode(v.join("\n"))));
  return [...b.slice(0, 16)].map(x => x.toString(16).padStart(2, "0")).join("");
}
const tkey = m => [m.leave, m.arr, ...m.rides.filter(r => !r.demand).map(r => `${r.name}~${r.pdep}`)].join("|");
async function btn(label, a, w, t = "") {
  const d = ymd(now()), q = new URLSearchParams({ a, d, w, t, s: await sign(a, d, w, t) });
  return { action: "http", label, url: `${E("PAGE_URL")}act?${q}`, method: "POST", clear: true };
}
async function buttons(w, trip) {
  if (!env.RELAY_KEY || !E("PAGE_URL")) return [];
  return Promise.all([trip && btn(`🚶 Leaving ${T(trip.leave)}`, "go", w, tkey(trip)), btn(`🔕 Mute till ${E(w === "am" ? "AM_TO" : "PM_TO")}`, "mute", w),
    w === "am" && btn("🏠 WFH today", "off", w)].filter(Boolean));
}
const flags = async (d, w) => ({ off: !!(await env.KV.get(`off:${d}`)), ...((await env.KV.get(`x:${d}:${w}`, "json")) || {}) });

async function act(url) {
  const q = Object.fromEntries(url.searchParams), { a, d, w, t = "" } = q, n = now();
  if (!["go", "mute", "off", "undo"].includes(a) || !["am", "pm"].includes(w) || d !== ymd(n) || q.s !== await sign(a, d, w, t))
    return new Response("forbidden", { status: 403 });
  const xk = `x:${d}:${w}`, x = (await env.KV.get(xk, "json")) || {}, ttl = { expirationTtl: 2 * 86400 }, undo = [await btn("↩ Undo", "undo", w)];
  let title, message;
  if (a === "off") { await env.KV.put(`off:${d}`, "1", ttl); title = "🏠 WFH today: no commute pings"; message = "Delays are still logged for /stats."; }
  else if (a === "mute") { await env.KV.put(xk, JSON.stringify({ ...x, mute: true }), ttl); title = `🔕 Muted till ${E(w === "am" ? "AM_TO" : "PM_TO")}`; message = "Still checking and logging, just quiet."; }
  else if (a === "go") {
    const [leave, arr, ...rides] = t.split("|"), rs = rides.map(r => r.split("~"));
    await env.KV.put(xk, JSON.stringify({ ...x, track: { leave: +leave, arr: +arr, rides: rs.map(([nm, p]) => JSON.stringify([nm, +p])) } }), ttl);
    title = `🚶 Watching your ${rs.map(([nm, p]) => `${nm} ${T(+p)}`).join(" → ")}`;
    message = `Arrive ${T(+arr)}. You'll only hear about these rides now; no time-to-go or hourly pings.`;
  } else { await env.KV.delete(`off:${d}`); await env.KV.delete(xk); title = "🔔 Commute pings back on"; message = "Muting, WFH and trip watching cleared for this session."; }
  await send({ title, message, priority: 2, tags: ["ok_hand"], ...(a !== "undo" && { actions: undo }) });
  return new Response("ok\n");
}

async function tick(scheduled) {
  const n = now(), slot = now(scheduled) - now(scheduled) % (5 * MIN), w = session(n);
  if (wd(n) === 4 && n >= hm(n, "17:45")) await weekly(n);
  if (!w) return console.log("no session", iso(n));
  const key = `st:${ymd(n)}:${w}`, back = w === "pm";
  const st = (await env.KV.get(key, "json")) || { seen: null, hour: null, pinged: 0, gone: false, fails: 0, good: 0 };
  const save = () => env.KV.put(key, JSON.stringify(st), { expirationTtl: 2 * 86400 });
  // off/mute: keep checking and logging, send nothing. Watching a trip: only its rides, until it arrives
  const f = await flags(ymd(n), w), track = f.track && n <= f.track.arr ? new Set(f.track.rides) : null;
  const quiet = f.off || f.mute || (f.track && !track);
  let s;
  try { s = await snapshot(back, track && f.track.leave); }
  catch (e) {
    if (++st.fails === OUTAGE && !quiet) await outage(st.good);
    await save();
    throw e;
  }
  if (track) for (const m of s.opts) if (m.rides.some(r => track.has(JSON.stringify([r.name, r.pdep])))) m.gone = false;
  try { await log(s, w); } catch (e) { console.log("history not saved:", e.message); }
  const restored = st.fails >= OUTAGE;
  Object.assign(st, { fails: 0, good: n });
  const k = sig(s), seen = st.seen || [], mine = r => !track || track.has(r);
  const nw = st.seen ? k.filter(x => !seen.includes(x) && mine(ride(x))) : [];
  const ok = fine(s), still = new Set(k.map(ride));
  const cleared = [...new Set(seen.map(ride))].filter(r => ok.has(r) && !still.has(r) && mine(r));
  let hourly = !track && hourOf(slot) !== st.hour && slot - st.pinged >= 30 * MIN;
  const goAt = back ? E("WORK_LEAVE") : E("BRIEF_LEAVE");
  if (goAt && !st.gone && !track && !quiet) {
    const t0 = hm(slot, goAt), go = s.opts.find(m => m.ok && !m.gone && m.leave >= t0);
    if (go && n >= t0 - 30 * MIN && go.leave - n <= 12 * MIN) {
      await goPing(s, go, await buttons(w, go)); st.gone = true; hourly = false; await save();
    }
  }
  if (!quiet && (nw.length || cleared.length || hourly || restored)) {
    await notify(s, nw, cleared, restored, await buttons(w, !track && s.rec)); st.pinged = slot;
  }
  Object.assign(st, { hour: hourOf(slot), seen: [...new Set([...seen, ...k])].filter(x => !cleared.includes(ride(x))) });
  await save();
}

// starts the brief on GitHub at 06:15, 14:15 and 19:15 Berlin: GitHub's own schedule runs hours late.
// The cron fires at both UTC offsets; only the one that is the right Berlin hour dispatches. brief.py decides the rest from its clock.
const BRIEF_CRON = "15 4,5,12,13,17,18 * * *";
async function kick(at) {
  const h = hourOf(now(at));
  if (![6, 14, 19].includes(h)) return console.log("no brief at", T(now(at)));
  if (!env.GH_TOKEN) return console.log("GH_TOKEN not set");
  await get(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/brief.yml/dispatches`, 3, { method: "POST",
    headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "commute-worker" },
    body: JSON.stringify({ ref: "main", inputs: { auto: "true" } }) });
  console.log("brief started", T(now(at)));
}

const recent = {};  // the last look at RMV per direction, good for a minute
async function look(back, fresh) {
  const c = recent[+back];
  return !fresh && c && Date.now() - c.t < MIN ? c : recent[+back] = { s: await snapshot(back), t: Date.now() };
}
const keyed = req => env.RELAY_KEY && req.headers.get("x-relay-key") === env.RELAY_KEY;

export default {
  async fetch(req, e) {
    env = e;
    const url = new URL(req.url);
    if (url.pathname.startsWith("/hapi/")) {
      if (!keyed(req) || req.method !== "GET") return new Response("forbidden", { status: 403 });
      const r = await fetch("https://www.rmv.de" + url.pathname + url.search, { headers: { accept: "application/json", "user-agent": "commute-relay" } });
      return new Response(r.body, { status: r.status, headers: { "content-type": r.headers.get("content-type") || "application/json" } });
    }
    if (url.pathname === "/_trip") {
      if (!keyed(req)) return new Response("forbidden", { status: 403 });
      try { return Response.json(await chunk(Object.fromEntries(url.searchParams))); }
      catch (err) { return new Response(err.message, { status: 502 }); }
    }
    if (url.pathname === "/ping") {
      if (!keyed(req)) return new Response("forbidden", { status: 403 });
      const s = await snapshot(hourOf(now()) >= 12);
      await notify(s);
      return new Response("sent\n");
    }
    if (url.pathname === "/act") return req.method === "POST" ? act(url) : new Response("POST only", { status: 405 });
    if (url.pathname === "/stats") {
      const days = [7, 28, 90].includes(+url.searchParams.get("days")) ? +url.searchParams.get("days") : 28;
      const rs = env.DB ? await stats(ymd(now() - (days - 1) * DAY)) : [];
      return new Response(statsPage(rs, days), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    if (url.pathname === "/live") {
      try { return Response.json(live((await look(url.searchParams.get("back") === "1")).s), { headers: { "cache-control": "no-store" } }); }
      catch (err) { console.log("live failed:", err.message); return new Response("RMV is not answering", { status: 502 }); }
    }
    if (url.pathname !== "/") return new Response("not found", { status: 404 });
    let c;
    try { c = await look(hourOf(now()) >= 12, url.searchParams.has("fresh")); }
    catch (err) { console.log("page failed:", err.message); return new Response("RMV is not answering right now. Try again in a minute.", { status: 502 }); }
    return new Response(c.html ||= render(c.s), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  },
  async scheduled(ev, e) {
    env = e;
    await (ev.cron === BRIEF_CRON ? kick : tick)(ev.scheduledTime);
  },
};
