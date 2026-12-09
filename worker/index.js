/* CR Bakery booking service: one order per date and 30-minute time (a delivery holds the
   2 hours around its time - see DELIVERY_BEFORE_MIN / DELIVERY_AFTER_MIN), plus a delivery fee calculator that never reveals the pickup address.
   Runs as a Cloudflare Worker with a D1 database bound as DB.
   Settings (Worker > Settings > Variables and Secrets):
     ALLOWED_ORIGINS  comma-separated site addresses allowed to call this service
     ADMIN_KEY        secret used to open the /admin page
     PICKUP_LAT       secret: pickup latitude (a plain number, e.g. 38.xxxxx) - never logged or returned
     PICKUP_LNG       secret: pickup longitude (a plain number, e.g. -121.xxxxx) - never logged or returned
     ORS_API_KEY      secret: free API key from openrouteservice.org, used to look up driving distance
   The site calls /slots, /reserve, /finalize, /delivery-quote, and for weekend hot food
   /hot-capacity, /hot-reserve and /hot-finalize (at most HOT_BOX_LIMIT boxes per pickup day). Booked times are freed from /admin.
   /delivery-quote never receives, stores or returns the pickup address or coordinates - only the
   resulting miles and fee. See README.md for setup, including how to find your own coordinates
   without sharing them with anyone. */

const HOLD_MINUTES = 5; // a time held while an order is being sent frees itself after this long
const MAX_PER_HOUR = 5;    // most times one visitor (IP address) can hold or book in an hour
const OPEN_MIN = 10 * 60;  // 10:00 AM, the first pickup or delivery time
const CLOSE_MIN = 19 * 60; // 7:00 PM, the last pickup or delivery time
const SLOT_MIN = 30;       // pickup and delivery times are offered every 30 minutes (10:00, 10:30, 11:00, ...)
const MAX_DELIVERY_MILES = 20; // addresses farther than this by driving distance are declined for delivery
/* A delivery blocks the time around it so no pickup or other delivery is booked while you're out.
   A 2:00 PM delivery with 60 / 60 holds 1:00 PM up to (not including) 3:00 PM. Keep these in step
   with deliveryBlock in js/site-config.js, which only decides what the order form shows. */
const DELIVERY_BEFORE_MIN = 60;
const DELIVERY_AFTER_MIN = 60;
/* Weekend hot food (tamales): at most this many boxes per pickup day. Each half dozen or dozen
   is one box. The count lives in its own table, hot_boxes, which this service creates by itself. */
const HOT_BOX_LIMIT = 30;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    try {
      const path = url.pathname;
      if (request.method === "GET" && path === "/slots") return await getSlots(url, env, cors);
      if (request.method === "POST" && path === "/reserve") return await reserve(request, env, cors, url);
      if (request.method === "POST" && path === "/finalize") return await finalize(request, env, cors);
      if (request.method === "GET" && path === "/delivery-quote") return await deliveryQuote(url, env, cors);
      if (request.method === "GET" && path === "/hot-capacity") return await hotCapacity(url, env, cors);
      if (request.method === "POST" && path === "/hot-reserve") return await hotReserve(request, env, cors);
      if (request.method === "POST" && path === "/hot-finalize") return await hotFinalize(request, env, cors);
      if (path === "/release") return await release(request, env, url);
      if (path === "/admin") return await admin(request, env, url);
      if (path === "/orders") return await ordersPage(request, env, url);
      return json({ error: "Not found" }, 404, cors);
    } catch (err) {
      return json({ error: "Server error" }, 500, cors);
    }
  },
};

/* ---------- Site-facing calls ---------- */

async function getSlots(url, env, cors) {
  const date = url.searchParams.get("date") || "";
  if (!validDate(date)) return json({ error: "Bad date" }, 400, cors);
  await cleanup(env);
  const rows = await env.DB.prepare("SELECT time FROM bookings WHERE date = ?").bind(date).all();
  return json({ taken: rows.results.map((r) => r.time) }, 200, cors);
}

async function reserve(request, env, cors, url) {
  const body = await readJson(request);
  if (!body) return json({ error: "Bad request" }, 400, cors);
  const date = String(body.date || "");
  const time = String(body.time || "");
  const name = String(body.name || "").slice(0, 100);
  const isDelivery = body.kind === "delivery";
  if (!validDate(date) || !validTime(time) || !name) return json({ error: "Bad request" }, 400, cors);
  const yesterday = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
  if (date < yesterday) return json({ error: "Date is in the past" }, 400, cors);

  await cleanup(env);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  // Counts orders, not the extra rows a delivery uses to block its window (their tokens contain "-")
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE ip = ? AND created_at > ? AND token NOT LIKE '%-%'")
    .bind(ip, Date.now() - 3600 * 1000).first();
  if (recent && recent.n >= MAX_PER_HOUR) return json({ error: "Too many requests" }, 429, cors);

  const token = randomToken();
  const now = Date.now();
  /* The chosen time is saved under the token. A delivery also saves every other 30-minute time in
     its window under token-1, token-2, ... All rows go in together or not at all, so if any time in
     the window is already taken, nothing is held and the customer is asked to pick another time. */
  const times = isDelivery ? deliveryWindow(time) : [time];
  /* Older orders may sit on a quarter hour (10:15, 10:45) from before times went to every 30 minutes.
     Treat one of those as taking the half hour it falls in. */
  const span = [toMin(times[0]), toMin(times[times.length - 1]) + SLOT_MIN - 1];
  const clash = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM bookings WHERE date = ? AND (CAST(substr(time, 1, 2) AS INTEGER) * 60 + CAST(substr(time, 4, 2) AS INTEGER)) BETWEEN ? AND ?"
  ).bind(date, span[0], span[1]).first();
  if (clash && clash.n > 0) return json({ error: "That time is taken" }, 409, cors);
  const insert = "INSERT INTO bookings (date, time, name, status, token, ip, created_at, expires_at) VALUES (?, ?, ?, 'hold', ?, ?, ?, ?)";
  let extra = 0;
  const statements = times.map((t) => env.DB.prepare(insert)
    .bind(date, t, name, t === time ? token : token + "-" + (++extra), ip, now, now + HOLD_MINUTES * 60000));
  try {
    await env.DB.batch(statements);
  } catch (err) {
    if (String((err && err.message) || err).includes("UNIQUE")) return json({ error: "That time is taken" }, 409, cors);
    throw err;
  }
  return json({ ok: true, token: token, releaseUrl: url.origin + "/release?token=" + token }, 200, cors);
}

async function finalize(request, env, cors) {
  const body = await readJson(request);
  const token = body ? String(body.token || "") : "";
  if (!token) return json({ error: "Bad request" }, 400, cors);
  if (!validToken(token)) return json({ error: "Bad request" }, 400, cors);
  const result = await env.DB.prepare(
    "UPDATE bookings SET status = 'booked', expires_at = NULL WHERE (token = ? OR substr(token, 1, ?) = ?) AND (status = 'booked' OR expires_at >= ?)"
  ).bind(token, token.length + 1, token + "-", Date.now()).run();
  if (result.meta.changes > 0) await saveOrder(env, token, "cake", body.order);
  return json({ ok: result.meta.changes > 0 }, 200, cors);
}

/* Calculates a driving-distance delivery fee without ever revealing the pickup point.
   address, baseFee, baseMiles and perMile come from the customer's browser (baseFee/baseMiles/perMile
   just mirror the site's own public pricing - nothing financial depends on this quote; a real order
   is always confirmed by the owner). PICKUP_LAT/PICKUP_LNG/ORS_API_KEY are secrets set in Cloudflare
   and are never included in the response. Addresses farther than MAX_DELIVERY_MILES are declined
   (reason "too_far") before any fee is calculated. */
async function deliveryQuote(url, env, cors) {
  const address = (url.searchParams.get("address") || "").trim().slice(0, 200);
  const baseFeeRaw = url.searchParams.get("baseFee"), baseMilesRaw = url.searchParams.get("baseMiles"), perMileRaw = url.searchParams.get("perMile");
  if (address.length < 8) return json({ ok: false, reason: "address" }, 200, cors);
  if (baseFeeRaw === null || baseMilesRaw === null || perMileRaw === null) return json({ ok: false, reason: "pricing" }, 200, cors);
  const baseFee = Number(baseFeeRaw), baseMiles = Number(baseMilesRaw), perMile = Number(perMileRaw);
  if (!isFinite(baseFee) || !isFinite(baseMiles) || !isFinite(perMile)) return json({ ok: false, reason: "pricing" }, 200, cors);
  if (!env.ORS_API_KEY || !env.PICKUP_LAT || !env.PICKUP_LNG) return json({ ok: false, reason: "not_configured" }, 200, cors);

  try {
    const geoRes = await fetch("https://api.openrouteservice.org/geocode/search?" + new URLSearchParams({
      api_key: env.ORS_API_KEY, text: address, size: "1", "boundary.country": "US"
    }));
    if (!geoRes.ok) return json({ ok: false, reason: "geocode" }, 200, cors);
    const geo = await geoRes.json();
    const feature = geo.features && geo.features[0];
    if (!feature) return json({ ok: false, reason: "not_found" }, 200, cors);
    const [lon, lat] = feature.geometry.coordinates;

    const dirRes = await fetch("https://api.openrouteservice.org/v2/directions/driving-car?" + new URLSearchParams({
      api_key: env.ORS_API_KEY,
      start: env.PICKUP_LNG + "," + env.PICKUP_LAT,
      end: lon + "," + lat
    }));
    if (!dirRes.ok) return json({ ok: false, reason: "route" }, 200, cors);
    const dir = await dirRes.json();
    const summary = dir.features && dir.features[0] && dir.features[0].properties && dir.features[0].properties.summary;
    if (!summary) return json({ ok: false, reason: "route" }, 200, cors);

    const miles = summary.distance / 1609.344;
    if (miles > MAX_DELIVERY_MILES) return json({ ok: false, reason: "too_far", maxMiles: MAX_DELIVERY_MILES }, 200, cors);
    const fee = baseFee + Math.max(0, miles - baseMiles) * perMile;
    return json({ ok: true, miles: Math.round(miles * 10) / 10, fee: Math.round(fee * 100) / 100 }, 200, cors);
  } catch (err) {
    return json({ ok: false, reason: "error" }, 200, cors);
  }
}

/* ---------- Weekend hot food: boxes per pickup day ---------- */

/* One row per box. A box takes the lowest free number from 1 to HOT_BOX_LIMIT for its date, and
   UNIQUE (date, slot) makes it impossible for two orders to take the same number, so the limit
   holds even when two customers order at the same moment. */
async function hotTable(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS hot_boxes (id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, slot INTEGER NOT NULL, " +
    "name TEXT, token TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'hold', ip TEXT, created_at INTEGER NOT NULL, expires_at INTEGER, UNIQUE (date, slot))"
  ).run();
  const now = Date.now();
  const cutoff = new Date(now - 24 * 3600 * 1000).toISOString().slice(0, 10);
  await env.DB.prepare("DELETE FROM hot_boxes WHERE (status = 'hold' AND expires_at < ?) OR date < ?").bind(now, cutoff).run();
}

async function hotCapacity(url, env, cors) {
  const dates = (url.searchParams.get("dates") || "").split(",").filter(validDate).slice(0, 40);
  if (!dates.length) return json({ error: "Bad dates" }, 400, cors);
  await hotTable(env);
  const rows = await env.DB.prepare(
    "SELECT date, COUNT(*) AS n FROM hot_boxes WHERE date IN (" + dates.map(() => "?").join(",") + ") GROUP BY date"
  ).bind(...dates).all();
  const used = {};
  rows.results.forEach((r) => { used[r.date] = r.n; });
  const left = {};
  dates.forEach((d) => { left[d] = Math.max(0, HOT_BOX_LIMIT - (used[d] || 0)); });
  return json({ limit: HOT_BOX_LIMIT, left: left }, 200, cors);
}

async function hotReserve(request, env, cors) {
  const body = await readJson(request);
  if (!body) return json({ error: "Bad request" }, 400, cors);
  const date = String(body.date || "");
  const boxes = Number(body.boxes);
  const name = String(body.name || "").slice(0, 100);
  if (!validDate(date) || !Number.isInteger(boxes) || boxes < 1 || boxes > HOT_BOX_LIMIT || !name) return json({ error: "Bad request" }, 400, cors);
  const yesterday = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
  if (date < yesterday) return json({ error: "Date is in the past" }, 400, cors);
  await hotTable(env);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  const recent = await env.DB.prepare("SELECT COUNT(DISTINCT token) AS n FROM hot_boxes WHERE ip = ? AND created_at > ?")
    .bind(ip, Date.now() - 3600 * 1000).first();
  if (recent && recent.n >= MAX_PER_HOUR) return json({ error: "Too many requests" }, 429, cors);

  const token = randomToken();
  for (let attempt = 0; attempt < 3; attempt++) {
    const taken = await env.DB.prepare("SELECT slot FROM hot_boxes WHERE date = ?").bind(date).all();
    const used = new Set(taken.results.map((r) => r.slot));
    const free = [];
    for (let n = 1; n <= HOT_BOX_LIMIT && free.length < boxes; n++) if (!used.has(n)) free.push(n);
    if (free.length < boxes) return json({ error: "Not enough boxes left", left: HOT_BOX_LIMIT - used.size }, 409, cors);
    const now = Date.now();
    try {
      await env.DB.batch(free.map((n) => env.DB.prepare(
        "INSERT INTO hot_boxes (date, slot, name, token, status, ip, created_at, expires_at) VALUES (?, ?, ?, ?, 'hold', ?, ?, ?)"
      ).bind(date, n, name, token, ip, now, now + HOLD_MINUTES * 60000)));
      return json({ ok: true, token: token }, 200, cors);
    } catch (err) {
      if (!String((err && err.message) || err).includes("UNIQUE")) throw err;
      // Someone took one of those numbers a moment ago: look again
    }
  }
  return json({ error: "Busy, please try again" }, 409, cors);
}

async function hotFinalize(request, env, cors) {
  const body = await readJson(request);
  const token = body ? String(body.token || "") : "";
  if (!validToken(token)) return json({ error: "Bad request" }, 400, cors);
  await hotTable(env);
  const result = await env.DB.prepare(
    "UPDATE hot_boxes SET status = 'booked', expires_at = NULL WHERE token = ? AND (status = 'booked' OR expires_at >= ?)"
  ).bind(token, Date.now()).run();
  if (result.meta.changes > 0) await saveOrder(env, token, "hot", body.order);
  return json({ ok: result.meta.changes > 0 }, 200, cors);
}

/* ---------- Owner pages (opened from the order email or /admin) ---------- */

async function release(request, env, url) {
  let token = url.searchParams.get("token") || "";
  if (request.method === "POST") {
    const form = await request.formData();
    token = String(form.get("token") || token);
    if (!validToken(token)) return page("Already released", "<p>That time is already open, or the link is not valid.</p>");
    const result = await deleteOrder(env, token);
    return page("Time released", result.meta.changes > 0
      ? "<p>That time is open again for other customers.</p>"
      : "<p>That time was already released.</p>");
  }
  if (!validToken(token)) return page("Already released", "<p>That time is already open, or the link is not valid.</p>");
  const row = await env.DB.prepare("SELECT date, time, name FROM bookings WHERE token = ?").bind(token).first();
  if (!row) return page("Already released", "<p>That time is already open, or the link is not valid.</p>");
  const blocks = await env.DB.prepare("SELECT time FROM bookings WHERE substr(token, 1, ?) = ? ORDER BY time").bind(token.length + 1, token + "-").all();
  return page("Release this time?",
    "<p><strong>" + esc(row.name) + "</strong><br>" + esc(row.date) + " at " + esc(prettyTime(row.time)) +
    esc(windowNote(row.time, blocks.results.map((b) => b.time))) + "</p>" +
    '<form method="POST" action="/release"><input type="hidden" name="token" value="' + esc(token) + '">' +
    "<button>Release this time</button></form>");
}

async function admin(request, env, url) {
  const key = url.searchParams.get("key") || "";
  if (!env.ADMIN_KEY || key.length !== env.ADMIN_KEY.length || key !== env.ADMIN_KEY) {
    return page("Not allowed", "<p>Not allowed.</p>", 403);
  }
  await hotTable(env);
  if (request.method === "POST") {
    const form = await request.formData();
    if (form.get("hot")) {
      const t = String(form.get("hot"));
      if (validToken(t)) {
        await env.DB.prepare("DELETE FROM hot_boxes WHERE token = ?").bind(t).run();
        await ordersTable(env);
        await env.DB.prepare("DELETE FROM orders WHERE token = ?").bind(t).run();
      }
    }
    const picked = await env.DB.prepare("SELECT token FROM bookings WHERE id = ?").bind(Number(form.get("id"))).first();
    if (picked) await deleteOrder(env, picked.token.split("-")[0]);
  }
  await cleanup(env);
  const today = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
  const all = await env.DB.prepare(
    "SELECT id, date, time, name, status, token FROM bookings WHERE date >= ? ORDER BY date, time"
  ).bind(today).all();
  // One line per order: a delivery's extra rows (token-1, token-2, ...) are folded into its own line
  const blocksFor = {};
  all.results.forEach((r) => {
    const i = r.token.indexOf("-");
    if (i > 0) (blocksFor[r.token.slice(0, i)] = blocksFor[r.token.slice(0, i)] || []).push(r.time);
  });
  const rows = { results: all.results.filter((r) => r.token.indexOf("-") === -1) };
  const action = "/admin?key=" + encodeURIComponent(key);
  const list = rows.results.length
    ? rows.results.map((r) =>
        "<tr><td>" + esc(r.date) + "</td><td>" + esc(prettyTime(r.time) + windowNote(r.time, blocksFor[r.token] || [])) +
        "</td><td>" + esc(r.name) + "</td><td>" +
        (r.status === "hold" ? "waiting" : "booked") + "</td><td>" +
        '<form method="POST" action="' + esc(action) + '"><input type="hidden" name="id" value="' + r.id + '">' +
        "<button>Release</button></form></td></tr>").join("")
    : '<tr><td colspan="5">No booked times.</td></tr>';
  const hot = await env.DB.prepare(
    "SELECT date, name, token, MIN(status) AS status, COUNT(*) AS boxes FROM hot_boxes WHERE date >= ? GROUP BY token ORDER BY date, MIN(id)"
  ).bind(today).all();
  const perDay = {};
  hot.results.forEach((r) => { perDay[r.date] = (perDay[r.date] || 0) + r.boxes; });
  const hotList = hot.results.length
    ? hot.results.map((r) =>
        "<tr><td>" + esc(r.date) + "</td><td>" + esc(r.name) + "</td><td>" + r.boxes + "</td><td>" +
        (r.status === "hold" ? "waiting" : "booked") + "</td><td>" +
        '<form method="POST" action="' + esc(action) + '"><input type="hidden" name="hot" value="' + esc(r.token) + '">' +
        "<button>Release</button></form></td></tr>").join("")
    : '<tr><td colspan="5">No hot food orders.</td></tr>';
  const hotTotals = Object.keys(perDay).map((d) => esc(d) + ": " + perDay[d] + " of " + HOT_BOX_LIMIT + " boxes").join("<br>");
  return page("Booked times",
    '<p><a href="/orders?key=' + esc(encodeURIComponent(key)) + '">See today\'s orders with full details &rarr;</a></p>' +
    "<table><tr><th>Date</th><th>Time</th><th>Name</th><th>Status</th><th></th></tr>" + list + "</table>" +
    "<h2>Weekend hot food</h2>" + (hotTotals ? "<p>" + hotTotals + "</p>" : "") +
    "<table><tr><th>Pickup date</th><th>Name</th><th>Boxes</th><th>Status</th><th></th></tr>" + hotList + "</table>");
}

/* ---------- Orders of the day (owner only, opened with the admin key) ----------
   The site sends each order's details along when it confirms the booking. They are kept in their
   own table, orders, for ORDER_KEEP_DAYS so past days can still be looked up. */
const ORDER_KEEP_DAYS = 60;

async function ordersTable(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS orders (token TEXT PRIMARY KEY, kind TEXT NOT NULL, date TEXT NOT NULL, time TEXT, sort INTEGER, " +
    "fulfillment TEXT, name TEXT, phone TEXT, email TEXT, address TEXT, items TEXT, total TEXT, payment TEXT, notes TEXT, boxes INTEGER, created_at INTEGER NOT NULL)"
  ).run();
}

async function saveOrder(env, token, kind, o) {
  if (!o || typeof o !== "object") return;
  const t = (v, n) => String(v == null ? "" : v).slice(0, n);
  const date = t(o.date, 10);
  if (!validDate(date)) return;
  try {
    await ordersTable(env);
    await env.DB.prepare(
      "INSERT OR REPLACE INTO orders (token, kind, date, time, sort, fulfillment, name, phone, email, address, items, total, payment, notes, boxes, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(token, kind, date, t(o.time, 20), labelMinutes(t(o.time, 20)), t(o.fulfillment, 20), t(o.name, 100), t(o.phone, 40), t(o.email, 120),
      t(o.address, 300), t(o.items, 3000), t(o.total, 20), t(o.payment, 40), t(o.notes, 1000), Number(o.boxes) || null, Date.now()).run();
    await env.DB.prepare("DELETE FROM orders WHERE created_at < ?").bind(Date.now() - ORDER_KEEP_DAYS * 86400000).run();
  } catch (err) { /* the booking itself is already saved; details are a bonus */ }
}

/* "1:30 PM" -> 810, for sorting */
function labelMinutes(label) {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(String(label).trim());
  if (!m) return 9999;
  return ((Number(m[1]) % 12) + (/pm/i.test(m[3]) ? 12 : 0)) * 60 + Number(m[2]);
}

function pacificToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function shiftDate(iso, days) {
  const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10);
}
function longDate(iso) {
  return new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric", year: "numeric" });
}

async function ordersPage(request, env, url) {
  const key = url.searchParams.get("key") || "";
  if (!env.ADMIN_KEY || key.length !== env.ADMIN_KEY.length || key !== env.ADMIN_KEY) {
    return page("Not allowed", "<p>Not allowed.</p>", 403);
  }
  await ordersTable(env);
  await hotTable(env);
  await cleanup(env);
  const today = pacificToday();
  const date = validDate(url.searchParams.get("date") || "") ? url.searchParams.get("date") : today;
  const k = "key=" + encodeURIComponent(key);
  const link = (d, label) => '<a href="/orders?' + esc(k) + "&date=" + d + '">' + label + "</a>";

  const details = await env.DB.prepare("SELECT * FROM orders WHERE date = ?").bind(date).all();
  const byToken = {};
  details.results.forEach((r) => { byToken[r.token] = r; });
  /* Cheesecake orders: every booked time (older orders may have no details saved) */
  const booked = await env.DB.prepare("SELECT time, name, token FROM bookings WHERE date = ? AND status = 'booked' AND instr(token, '-') = 0").bind(date).all();
  const extra = await env.DB.prepare("SELECT DISTINCT substr(token, 1, instr(token, '-') - 1) AS base FROM bookings WHERE date = ? AND instr(token, '-') > 0").bind(date).all();
  const isDel = new Set(extra.results.map((r) => r.base));
  const cards = booked.results.map((b) => Object.assign({ kind: "cake", time: prettyTime(b.time), sort: toMin(b.time), name: b.name, token: b.token,
    fulfillment: isDel.has(b.token) ? "Delivery" : "Pickup" }, byToken[b.token] || {}));
  /* Hot food orders */
  const hot = await env.DB.prepare("SELECT token, name, COUNT(*) AS boxes FROM hot_boxes WHERE date = ? AND status = 'booked' GROUP BY token").bind(date).all();
  hot.results.forEach((h) => cards.push(Object.assign({ kind: "hot", name: h.name, token: h.token, boxes: h.boxes, sort: 9999 }, byToken[h.token] || {})));
  /* Past days: bookings are cleared after the date, so fall back to the saved details */
  const shown = new Set(cards.map((c) => c.token));
  details.results.forEach((r) => { if (!shown.has(r.token)) cards.push(r); });
  cards.sort((a, b) => (a.sort || 9999) - (b.sort || 9999));

  const cakes = cards.filter((c) => c.kind === "cake"), hots = cards.filter((c) => c.kind === "hot");
  const boxes = hots.reduce((n, c) => n + (Number(c.boxes) || 0), 0);
  const deliveries = cards.filter((c) => c.fulfillment === "Delivery").length;

  const card = (c) => {
    const lines = [];
    if (c.phone) lines.push('Phone: <a href="tel:' + esc(c.phone) + '">' + esc(c.phone) + "</a>");
    if (c.email) lines.push('Email: <a href="mailto:' + esc(c.email) + '">' + esc(c.email) + "</a>");
    if (c.fulfillment === "Delivery" && c.address) lines.push('Deliver to: <a href="https://maps.google.com/?q=' + esc(encodeURIComponent(c.address)) + '" target="_blank">' + esc(c.address) + "</a>");
    if (c.payment) lines.push("Payment: " + esc(c.payment) + (c.total ? " &middot; Total " + esc(c.total) : ""));
    else if (c.total) lines.push("Total: " + esc(c.total));
    if (c.boxes && c.kind === "hot") lines.push("Boxes: " + esc(c.boxes));
    return '<div class="o"><div class="oh"><span class="t">' + esc(c.time || "") + '</span>' +
      '<span class="tag ' + (c.fulfillment === "Delivery" ? "del" : "pick") + '">' + esc(c.fulfillment || "Pickup") + "</span>" +
      "<strong>" + esc(c.name || "") + "</strong></div>" +
      (c.items ? '<pre class="items">' + esc(c.items) + "</pre>" : (c.created_at ? "" : '<p class="muted">Placed before order details were saved: see the order email.</p>')) +
      (lines.length ? '<p class="meta">' + lines.join("<br>") + "</p>" : "") +
      (c.notes ? '<p class="notes">Notes: ' + esc(c.notes) + "</p>" : "") + "</div>";
  };

  /* The next 7 days at a glance */
  const week = [];
  for (let i = 0; i < 7; i++) week.push(shiftDate(today, i));
  const wb = await env.DB.prepare("SELECT date, COUNT(*) AS n FROM bookings WHERE date >= ? AND date <= ? AND status = 'booked' AND instr(token, '-') = 0 GROUP BY date").bind(week[0], week[6]).all();
  const wh = await env.DB.prepare("SELECT date, COUNT(DISTINCT token) AS n, COUNT(*) AS b FROM hot_boxes WHERE date >= ? AND date <= ? AND status = 'booked' GROUP BY date").bind(week[0], week[6]).all();
  const cnt = {};
  wb.results.forEach((r) => { cnt[r.date] = (cnt[r.date] || 0) + r.n; });
  wh.results.forEach((r) => { cnt[r.date] = (cnt[r.date] || 0) + r.n; });
  const weekHtml = '<div class="week">' + week.map((d) => {
    const label = new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
    return '<a class="day' + (d === date ? " on" : "") + (cnt[d] ? " has" : "") + '" href="/orders?' + esc(k) + "&date=" + d + '">' + esc(label) +
      "<b>" + (cnt[d] || 0) + "</b></a>";
  }).join("") + "</div>";

  const body =
    '<p class="nav">' + link(shiftDate(date, -1), "&larr; Previous day") + (date !== today ? " &middot; " + link(today, "Today") : "") +
      " &middot; " + link(shiftDate(date, 1), "Next day &rarr;") + "</p>" +
    '<form method="GET" action="/orders" class="pick"><input type="hidden" name="key" value="' + esc(key) + '">' +
      '<input type="date" name="date" value="' + date + '"> <button>Go</button></form>' +
    weekHtml +
    "<h2>" + esc(longDate(date)) + (date === today ? " (today)" : "") + "</h2>" +
    '<p class="sum">' + cakes.length + " cake order" + (cakes.length === 1 ? "" : "s") +
      (hots.length ? " &middot; " + hots.length + " tamale order" + (hots.length === 1 ? "" : "s") + " (" + boxes + " box" + (boxes === 1 ? "" : "es") + ")" : "") +
      (deliveries ? " &middot; " + deliveries + " deliver" + (deliveries === 1 ? "y" : "ies") : "") + "</p>" +
    (cakes.length ? "<h3>Cheesecakes and treats</h3>" + cakes.map(card).join("") : "") +
    (hots.length ? "<h3>Tamales</h3>" + hots.map(card).join("") : "") +
    (cards.length ? "" : '<p class="muted">No orders for this day.</p>') +
    '<p class="foot"><a href="/admin?' + esc(k) + '">Booked times and Release buttons</a> &middot; <a href="#" onclick="print();return false">Print this day</a></p>';

  return page("Orders", '<style>body{max-width:44rem}h2{margin:1.25rem 0 .25rem}h3{margin:1.5rem 0 .5rem;color:#8a6d1f}' +
    ".nav a,.foot a{color:#202b5e}.pick{margin:.5rem 0 1rem}.pick input{font:inherit;padding:.4rem}" +
    ".week{display:flex;flex-wrap:wrap;gap:.4rem;margin:.5rem 0}.day{flex:1 1 5.5rem;border:1px solid #dcdfea;border-radius:4px;padding:.4rem .5rem;" +
    "text-decoration:none;color:#555;font-size:.85rem;text-align:center}.day b{display:block;font-size:1.2rem;color:#999}.day.has b{color:#202b5e}" +
    ".day.on{border-color:#202b5e;background:#f2f4fa}.sum{color:#555}.o{border:1px solid #dcdfea;border-left:4px solid #c9a14a;border-radius:4px;padding:.75rem 1rem;margin:.6rem 0}" +
    ".oh{display:flex;gap:.6rem;align-items:baseline;flex-wrap:wrap}.t{font-weight:600;min-width:5rem}.tag{font-size:.75rem;padding:.1rem .45rem;border-radius:3px;background:#eef0f6}" +
    ".tag.del{background:#fbeccb}.items{white-space:pre-wrap;font:inherit;margin:.5rem 0;background:#fafafa;padding:.5rem .6rem;border-radius:3px}" +
    ".meta{margin:.25rem 0;font-size:.95rem}.meta a{color:#202b5e}.notes{margin:.25rem 0;font-style:italic}.muted{color:#888}" +
    "@media print{.nav,.pick,.week,.foot{display:none}.o{break-inside:avoid}}</style>" + body);
}

/* ---------- Helpers ---------- */

/* Removes holds that ran out and bookings for dates that have passed */
async function cleanup(env) {
  const now = Date.now();
  const cutoff = new Date(now - 24 * 3600 * 1000).toISOString().slice(0, 10);
  await env.DB.prepare("DELETE FROM bookings WHERE (status = 'hold' AND expires_at < ?) OR date < ?").bind(now, cutoff).run();
}

/* Every 30-minute time a delivery at `time` holds, within opening hours */
function deliveryWindow(time) {
  const start = toMin(time) - DELIVERY_BEFORE_MIN, end = toMin(time) + DELIVERY_AFTER_MIN;
  const out = [];
  for (let t = Math.max(start, OPEN_MIN); t < end && t <= CLOSE_MIN; t += SLOT_MIN) out.push(fromMin(t));
  return out;
}

/* " (delivery, holds 1:00 PM - 3:00 PM)" for a delivery; "" for a pickup */
function windowNote(time, blockTimes) {
  if (!blockTimes.length) return "";
  const all = blockTimes.concat([time]).map(toMin).sort((a, b) => a - b);
  return " (delivery, holds " + prettyTime(fromMin(all[0])) + " - " + prettyTime(fromMin(all[all.length - 1] + SLOT_MIN)) + ")";
}

/* Frees an order's time, plus the rest of the window if it was a delivery.
   (Matches the delivery rows with substr, not LIKE: Cloudflare's database refuses LIKE patterns over
   50 characters, and tokens are 64.) */
async function deleteOrder(env, token) {
  await ordersTable(env);
  await env.DB.prepare("DELETE FROM orders WHERE token = ?").bind(token).run();
  return env.DB.prepare("DELETE FROM bookings WHERE token = ? OR substr(token, 1, ?) = ?").bind(token, token.length + 1, token + "-").run();
}

function validToken(s) {
  return /^[0-9a-f]{64}$/.test(s);
}

function toMin(s) {
  return Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
}

function fromMin(m) {
  return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
}

async function readJson(request) {
  try { return await request.json(); } catch (err) { return null; }
}

function randomToken() {
  return crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
}

function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function validTime(s) {
  const m = /^(\d{2}):(\d{2})$/.exec(s);
  if (!m) return false;
  const t = Number(m[1]) * 60 + Number(m[2]);
  return t >= OPEN_MIN && t <= CLOSE_MIN && t % SLOT_MIN === 0;
}

function prettyTime(s) {
  const h = Number(s.slice(0, 2)), m = s.slice(3, 5);
  return ((h + 11) % 12 + 1) + ":" + m + (h < 12 ? " AM" : " PM");
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const headers = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
  if (allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: Object.assign({}, cors, { "Content-Type": "application/json", "Cache-Control": "no-store" }),
  });
}

function page(title, body, status) {
  const doc = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><title>' + esc(title) + " | CR Bakery</title>" +
    "<style>body{font:17px/1.5 system-ui,sans-serif;color:#1c2140;max-width:34rem;margin:2.5rem auto;padding:0 1.25rem}" +
    "h1{font-weight:400;color:#202b5e}button{font:inherit;padding:.6rem 1.1rem;background:#202b5e;color:#fff;border:0;border-radius:3px;cursor:pointer}" +
    "table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.4rem .5rem;border-bottom:1px solid #dcdfea}form{margin:0}</style></head><body>" +
    "<h1>" + esc(title) + "</h1>" + body + "</body></html>";
  return new Response(doc, { status: status || 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}
