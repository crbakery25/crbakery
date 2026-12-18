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

/* Daily cheesecake limits: on these dates, no more orders once this many cheesecakes are booked.
   Add a date to set a limit; remove it to lift the limit. */
const CAKE_LIMITS = {
  "2026-12-24": 10,
  "2026-12-25": 10
};
/* Names of the cheesecakes on the menu, used to count cakes in orders saved before the site sent a
   cake count (a 6-inch round is listed as "Name (6-inch)"). */
const CAKE_NAMES = new Set(["Pomegranate Cheesecake", "Pumpkin Cheesecake", "Blueberry Crumble", "Apple Crumble", "Fresh Strawberry",
  "Berry Bliss", "Triple Berry", "Raspberry", "Peach", "Classic Blueberry", "Zesty Lemon", "Classic Cheesecake",
  "Blueberry & Apple Crumble", "Lemon & Blueberry Crumble", "Lemon & Apple Crumble", "Classic Blueberry & Strawberry",
  "Strawberry & Triple Berry", "Classic Blueberry & Triple Berry", "Classic Blueberry & Lemon"]);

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
  const limit = CAKE_LIMITS[date];
  const out = { taken: rows.results.map((r) => r.time) };
  if (limit) { out.cakeLimit = limit; out.cakesLeft = Math.max(0, limit - await cakesUsed(env, date)); }
  return json(out, 200, cors);
}

/* The bookings table gets a "cakes" column (how many cheesecakes the order has) the first time it's needed */
async function cakeColumn(env) {
  const cols = await env.DB.prepare("PRAGMA table_info(bookings)").all();
  if (!cols.results.some((c) => c.name === "cakes")) await env.DB.prepare("ALTER TABLE bookings ADD COLUMN cakes INTEGER").run();
}

/* Counts the cheesecakes in an order's saved item lines, e.g. "2 x Triple Berry ($55 each)" */
function cakesInItems(items) {
  let n = 0;
  String(items || "").split("\n").forEach((line) => {
    const m = /^(\d+)\s*x\s+(.+?)(?:\s+\(\$[^)]*\))?$/.exec(line.trim());
    if (m && CAKE_NAMES.has(m[2].replace(/\s*\([^)]*\)$/, "").trim())) n += Number(m[1]);
  });
  return n;
}

/* Cheesecakes already booked (or being booked right now) for a date */
async function cakesUsed(env, date) {
  await cakeColumn(env);
  await ordersTable(env);
  const rows = await env.DB.prepare(
    "SELECT b.cakes AS cakes, o.items AS items FROM bookings b LEFT JOIN orders o ON o.token = b.token WHERE b.date = ? AND instr(b.token, '-') = 0"
  ).bind(date).all();
  /* Older orders: count from their saved items; an order with no saved items counts as 1 cheesecake */
  return rows.results.reduce((n, r) => n + (r.cakes != null ? Number(r.cakes) : r.items ? cakesInItems(r.items) : 1), 0);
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
  /* Daily cheesecake limit */
  const cakes = Math.max(0, Math.min(500, parseInt(body.cakes, 10) || 0));
  const limit = CAKE_LIMITS[date];
  if (limit && cakes > 0) {
    const left = Math.max(0, limit - await cakesUsed(env, date));
    if (cakes > left) return json({ error: "Not enough cheesecakes left", reason: "cake_limit", left: left }, 409, cors);
  }
  await cakeColumn(env);
  const insert = "INSERT INTO bookings (date, time, name, status, token, ip, created_at, expires_at, cakes) VALUES (?, ?, ?, 'hold', ?, ?, ?, ?, ?)";
  let extra = 0;
  const statements = times.map((t) => env.DB.prepare(insert)
    .bind(date, t, name, t === time ? token : token + "-" + (++extra), ip, now, now + HOLD_MINUTES * 60000, t === time ? cakes : null));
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
/* Used in the text-message confirmation */
const PICKUP_ADDRESS = "4321 Woodmoss Ct, Sacramento, CA 95826";
const VENMO_URL = "https://venmo.com/code?user_id=3268553142697984963&created=1789952430";

/* "Text confirmation": opens the phone's Messages app to the customer with a ready-made message.
   sms:NUMBER?&body= works on both iPhone and Android. */
function smsLink(c) {
  let digits = String(c.phone || "").replace(/\D/g, "");
  if (digits.length === 10) digits = "1" + digits;
  if (digits.length < 11) return "";
  const first = String(c.name || "").trim().split(/\s+/)[0] || "there";
  const items = String(c.items || "").split("\n").map((l) => l.trim())
    .filter((l) => l && !/^delivery\b/i.test(l))
    .map((l) => l.replace(/\s+\(\$[^)]*\)$/, "")).join(", ");
  const day = new Date(c.date + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
  const isDel = c.fulfillment === "Delivery";
  let msg = "Hi " + first + "! Your CR Bakery order is confirmed" + (items ? ": " + items : "") + ". " +
    (isDel ? "Delivery " + day + (c.time ? " at " + c.time : "") + (c.address ? " to " + c.address : "") + "."
      : "Pickup " + day + (c.time ? " at " + c.time : "") + " at " + PICKUP_ADDRESS + ".");
  if (c.paid_at || c.payment === "Paid") msg += c.total ? " Total " + c.total + " (paid)." : " Your order is paid.";
  else if (c.payment === "Cash") msg += c.total ? " Total " + c.total + ", cash at " + (isDel ? "delivery" : "pickup") + "." : " Payment: cash at " + (isDel ? "delivery" : "pickup") + ".";
  else msg += (c.total ? " Total " + c.total + "." : "") + " Pay with Venmo: " + VENMO_URL;
  msg += " Thank you! - Cesar, CR Bakery";
  return "sms:+" + digits + "?&body=" + encodeURIComponent(msg);
}

async function ordersTable(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS orders (token TEXT PRIMARY KEY, kind TEXT NOT NULL, date TEXT NOT NULL, time TEXT, sort INTEGER, " +
    "fulfillment TEXT, name TEXT, phone TEXT, email TEXT, address TEXT, items TEXT, total TEXT, payment TEXT, notes TEXT, boxes INTEGER, created_at INTEGER NOT NULL, manual INTEGER)"
  ).run();
  /* Tables made before "manual" existed get the column once */
  const cols = await env.DB.prepare("PRAGMA table_info(orders)").all();
  for (const col of ["manual", "paid_at", "done_at"]) {
    if (!cols.results.some((c) => c.name === col)) await env.DB.prepare("ALTER TABLE orders ADD COLUMN " + col + " INTEGER").run();
  }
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

/* Every order for one date: booked times, tamale boxes and saved details, each order once */
async function dayOrders(env, date) {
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
  return cards;
}

/* What to make: adds up the items of a group of orders.
   Order lines look like "2 x Pomegranate Cheesecake ($50 each...)" or, for a mixed tamale box,
   "1 x Mixed Tamales, Dozen (6 Pork, 6 Chicken) ($35 each)". Lines that can't be read (orders typed
   in by hand) are listed as they are. */
function prepTotals(orders, isHot) {
  const items = {}, fill = {}, loose = [];
  let tamales = 0;
  orders.forEach((o) => {
    String(o.items || "").split("\n").map((l) => l.trim()).filter(Boolean).forEach((line) => {
      if (/^delivery\b/i.test(line) || /^[^:]+: -\$/.test(line)) return;   // delivery fee, discounts
      const m = /^(\d+)\s*x\s+(.+?)(?:\s+\(\$[^)]*\))?$/.exec(line);
      if (!m) { loose.push(o.name + ": " + line); return; }
      const qty = Number(m[1]); let name = m[2].trim();
      if (isHot) {
        const per = /half dozen/i.test(name) ? 6 : /dozen/i.test(name) ? 12 : 0;
        const mix = /\(([^)]*\d[^)]*)\)$/.exec(name);
        if (mix) {
          mix[1].split(",").forEach((part) => {
            const f = /^(\d+)\s+(.+)$/.exec(part.trim());
            if (f) { fill[f[2]] = (fill[f[2]] || 0) + qty * Number(f[1]); tamales += qty * Number(f[1]); }
          });
          name = name.replace(/\s*\([^)]*\)$/, "");
        } else if (per) {
          const f = name.replace(/\s*Tamales.*$/i, "").trim();
          fill[f] = (fill[f] || 0) + qty * per; tamales += qty * per;
        }
      }
      items[name] = (items[name] || 0) + qty;
    });
  });
  return { items: items, fill: fill, tamales: tamales, loose: loose };
}

/* "Deliveries today": every delivery of the day in time order, with map links and a whole-route link */
function routeHtml(list, isToday) {
  if (!list.length) return "";
  const withAddr = list.filter((c) => c.address);
  const route = withAddr.length
    ? '<a class="route" target="_blank" href="https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=' +
      esc(encodeURIComponent(withAddr[withAddr.length - 1].address)) +
      (withAddr.length > 1 ? "&waypoints=" + esc(encodeURIComponent(withAddr.slice(0, -1).map((c) => c.address).join("|"))) : "") +
      '">Open the whole route in Google Maps &rarr;</a>' : "";
  return '<div class="deliv"><p class="dh">&#128666; Deliveries ' + (isToday ? "today" : "this day") + " (" + list.length + ")</p><ol>" +
    list.map((c) => "<li><strong>" + esc(c.time || "") + "</strong> &middot; " + esc(c.name || "") +
      (c.kind === "hot" ? ' <span class="k">tamales</span>' : "") +
      (c.done_at ? ' <span class="b done">&check; Delivered</span>' : "") + "<br>" +
      (c.address ? '<a target="_blank" href="https://maps.google.com/?q=' + esc(encodeURIComponent(c.address)) + '">' + esc(c.address) + "</a>"
        : '<span class="muted">Address in the order email</span>') +
      (c.phone ? ' &middot; <a href="tel:' + esc(c.phone) + '">' + esc(c.phone) + "</a>" : "") + "</li>").join("") +
    "</ol>" + route + "</div>";
}

/* prep: how many of each cheesecake/treat are finished for a pickup date */
async function prepTable(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS prep (date TEXT NOT NULL, item TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (date, item))").run();
}

/* opts (cheesecakes only): { k, viewDate, prepDate, done: { itemName: count } } adds "done" buttons per item */
function prepHtml(orders, isHot, opts) {
  if (!orders.length) return '<p class="muted">Nothing to prep.</p>';
  const t = prepTotals(orders, isHot);
  let html = "";
  if (isHot && t.tamales) {
    html += '<div class="prep-box"><p class="prep-head">Tamales to make: <strong>' + t.tamales + "</strong></p><ul>" +
      Object.keys(t.fill).sort().map((f) => "<li><strong>" + t.fill[f] + "</strong> " + esc(f) + "</li>").join("") + "</ul></div>";
  }
  const names = Object.keys(t.items).sort();
  if (names.length && opts) {
    const done = opts.done || {};
    const form = (item, change, label, cls) =>
      '<form method="POST" action="/orders?' + esc(opts.k) + "&date=" + opts.viewDate + '">' +
      '<input type="hidden" name="action" value="prep"><input type="hidden" name="prepdate" value="' + opts.prepDate + '">' +
      '<input type="hidden" name="item" value="' + esc(item) + '"><input type="hidden" name="change" value="' + change + '">' +
      '<button class="' + cls + '">' + label + "</button></form>";
    const total = names.reduce((n, x) => n + t.items[x], 0);
    const finished = names.reduce((n, x) => n + Math.min(t.items[x], done[x] || 0), 0);
    html += '<div class="prep-box" id="prep-cake"><p class="prep-head">To make <span class="prog">' + finished + " of " + total + " done</span></p><ul class=\"todo\">" +
      names.map((n) => {
        const need = t.items[n], d = Math.min(need, done[n] || 0), all = d >= need;
        const btns = all ? form(n, "undo", "Undo", "undo")
          : need === 1 ? form(n, "up", "Mark done", "mark")
          : form(n, "up", "+1 done", "mark") + form(n, "all", "All done", "mark") + (d ? form(n, "undo", "Undo", "undo") : "");
        return '<li class="' + (all ? "is-done" : "") + '"><span class="what">' + (all ? "&check; " : "") + "<strong>" + need + " &times;</strong> " + esc(n) +
          (need > 1 && d && !all ? ' <span class="part">(' + d + " of " + need + " done)</span>" : "") + '</span><span class="pb">' + btns + "</span></li>";
      }).join("") + "</ul></div>";
  } else if (names.length) {
    html += '<div class="prep-box"><p class="prep-head">' + (isHot ? "Boxes to pack" : "To make") + "</p><ul>" +
      names.map((n) => "<li><strong>" + t.items[n] + " &times;</strong> " + esc(n) + "</li>").join("") + "</ul></div>";
  }
  if (t.loose.length) html += '<div class="prep-box"><p class="prep-head">Also (orders added by hand)</p><ul>' + t.loose.map((l) => "<li>" + esc(l) + "</li>").join("") + "</ul></div>";
  const noDetail = orders.filter((o) => !o.items).length;
  if (noDetail) html += '<p class="muted small">' + noDetail + " order" + (noDetail === 1 ? " has" : "s have") + " no saved items: check the order email.</p>";
  html += '<p class="prep-list">' + orders.map((o) => esc(o.time || "") + " &middot; " + esc(o.name || "") + " &middot; " + esc(o.fulfillment || "Pickup")).join("<br>") + "</p>";
  return html;
}

/* The "Add an order" form on the orders page */
function addForm(k, date, v, message) {
  const val = (n, d) => esc(v[n] != null ? v[n] : (d || ""));
  const sel = (n, opt, d) => ((v[n] || d) === opt ? " selected" : "");
  const times = [];
  for (let m = 10 * 60; m <= CLOSE_MIN; m += SLOT_MIN) times.push(prettyTime(fromMin(m)));
  return '<details class="add"' + (message && message.indexOf("err") !== -1 ? " open" : "") + "><summary>+ Add an order by hand</summary>" +
    '<form method="POST" action="/orders?' + esc(k) + "&date=" + date + '"><input type="hidden" name="action" value="add">' +
    '<div class="row"><div><label>What</label><select name="kind"><option value="cake"' + sel("kind", "cake", "cake") + ">Cheesecakes and treats</option>" +
      '<option value="hot"' + sel("kind", "hot") + ">Tamales</option></select></div>" +
      '<div><label>Pickup or delivery</label><select name="fulfillment"><option' + sel("fulfillment", "Pickup", "Pickup") + ">Pickup</option><option" + sel("fulfillment", "Delivery") + ">Delivery</option></select></div></div>" +
    '<div class="row"><div><label>Date</label><input type="date" name="date" required value="' + val("date", date) + '"></div>' +
      '<div><label>Time</label><select name="time" required>' + times.map((t) => "<option" + sel("time", t) + ">" + t + "</option>").join("") + "</select></div></div>" +
    '<label>Name</label><input name="name" required value="' + val("name") + '">' +
    '<div class="row"><div><label>Phone</label><input name="phone" type="tel" value="' + val("phone") + '"></div>' +
      '<div><label>Email</label><input name="email" type="email" value="' + val("email") + '"></div></div>' +
    '<label>Delivery address (deliveries only)</label><input name="address" value="' + val("address") + '">' +
    '<label>Items (one per line)</label><textarea name="items" rows="4" required placeholder="1 x Pomegranate Cheesecake&#10;1 dozen Pork Tamales">' + val("items") + "</textarea>" +
    '<div class="row"><div><label>Total</label><input name="total" placeholder="$50" value="' + val("total") + '"></div>' +
      '<div><label>Payment</label><select name="payment"><option' + sel("payment", "Venmo", "Venmo") + ">Venmo</option><option" + sel("payment", "Cash") + ">Cash</option><option" + sel("payment", "Paid") + ">Paid</option></select></div>" +
      '<div><label>Cheesecakes</label><input name="cakes" type="number" min="0" max="99" value="' + val("cakes") + '" placeholder="cakes only"></div>' +
      '<div><label>Tamale boxes</label><input name="boxes" type="number" min="0" max="' + HOT_BOX_LIMIT + '" value="' + val("boxes") + '" placeholder="tamales only"></div></div>' +
    '<label>Notes</label><input name="notes" value="' + val("notes") + '">' +
    '<label class="chk"><input type="checkbox" name="block" value="1"' + (v.date && !v.block ? "" : " checked") + "> Block this time on the website (tamales: count the boxes toward the daily limit)</label>" +
    "<button>Add order</button></form></details>";
}

/* Saves an order typed in by CR Bakery. Cheesecake orders can book their time (a delivery holds
   its 2-hour window) and tamale orders can take their boxes, so the website won't double-book. */
async function addManualOrder(env, form) {
  const g = (n, max) => String(form.get(n) || "").trim().slice(0, max);
  const v = { kind: g("kind", 10) === "hot" ? "hot" : "cake", fulfillment: g("fulfillment", 20) === "Delivery" ? "Delivery" : "Pickup",
    date: g("date", 10), time: g("time", 20), name: g("name", 100), phone: g("phone", 40), email: g("email", 120), address: g("address", 300),
    items: g("items", 3000), total: g("total", 20), payment: g("payment", 40), notes: g("notes", 1000), boxes: g("boxes", 3), cakes: g("cakes", 3), block: !!form.get("block") };
  if (!validDate(v.date) || !v.name || !v.items) return { ok: false, error: "Please fill in the date, name and items.", values: v };
  const mins = labelMinutes(v.time);
  if (mins === 9999) return { ok: false, error: "Please choose a time.", values: v };
  if (v.total && !v.total.startsWith("$")) v.total = "$" + v.total;
  const token = randomToken();
  const now = Date.now();
  const cakeCount = v.cakes === "" ? cakesInItems(v.items) : Math.max(0, parseInt(v.cakes, 10) || 0);
  if (v.block && v.kind === "cake" && CAKE_LIMITS[v.date] && cakeCount > 0) {
    const left = Math.max(0, CAKE_LIMITS[v.date] - await cakesUsed(env, v.date));
    if (cakeCount > left) return { ok: false, values: v, error: "Only " + left + " cheesecake" + (left === 1 ? " is" : "s are") + " left that day (limit " +
      CAKE_LIMITS[v.date] + "). Lower the number, or untick \"Block\" to save it anyway." };
  }
  if (v.block && v.kind === "cake") {
    const t24 = fromMin(mins);
    const times = v.fulfillment === "Delivery" ? deliveryWindow(t24) : [t24];
    const span = [toMin(times[0]), toMin(times[times.length - 1]) + SLOT_MIN - 1];
    const clash = await env.DB.prepare(
      "SELECT name, time FROM bookings WHERE date = ? AND (CAST(substr(time, 1, 2) AS INTEGER) * 60 + CAST(substr(time, 4, 2) AS INTEGER)) BETWEEN ? AND ? LIMIT 1"
    ).bind(v.date, span[0], span[1]).first();
    if (clash) return { ok: false, values: v, error: "That time is already taken by " + clash.name + "'s order" + (v.fulfillment === "Delivery" ? " (a delivery needs 1 hour free on each side)" : "") +
      ". Choose another time, or untick \"Block this time\" to save it anyway." };
    let extra = 0;
    await cakeColumn(env);
    await env.DB.batch(times.map((t) => env.DB.prepare(
      "INSERT INTO bookings (date, time, name, status, token, ip, created_at, expires_at, cakes) VALUES (?, ?, ?, 'booked', ?, 'manual', ?, NULL, ?)"
    ).bind(v.date, t, v.name, t === t24 ? token : token + "-" + (++extra), now, t === t24 ? cakeCount : null)));
  }
  const boxes = Math.max(0, Math.min(HOT_BOX_LIMIT, parseInt(v.boxes, 10) || 0));
  if (v.block && v.kind === "hot" && boxes > 0) {
    const taken = await env.DB.prepare("SELECT slot FROM hot_boxes WHERE date = ?").bind(v.date).all();
    const used = new Set(taken.results.map((r) => r.slot));
    const free = [];
    for (let n = 1; n <= HOT_BOX_LIMIT && free.length < boxes; n++) if (!used.has(n)) free.push(n);
    if (free.length < boxes) return { ok: false, values: v, error: "Only " + (HOT_BOX_LIMIT - used.size) + " tamale boxes are left that day. Lower the boxes, or untick \"Block\" to save it anyway." };
    await env.DB.batch(free.map((n) => env.DB.prepare(
      "INSERT INTO hot_boxes (date, slot, name, token, status, ip, created_at, expires_at) VALUES (?, ?, ?, ?, 'booked', 'manual', ?, NULL)"
    ).bind(v.date, n, v.name, token, now)));
  }
  await ordersTable(env);
  await env.DB.prepare(
    "INSERT INTO orders (token, kind, date, time, sort, fulfillment, name, phone, email, address, items, total, payment, notes, boxes, created_at, manual) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)"
  ).bind(token, v.kind, v.date, v.time, mins, v.fulfillment, v.name, v.phone, v.email, v.fulfillment === "Delivery" ? v.address : "",
    v.items, v.total, v.payment, v.notes, boxes || null, now).run();
  return { ok: true, values: v };
}

/* "1:30 PM" -> 810, for sorting */
function labelMinutes(label) {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(String(label).trim());
  if (!m) return 9999;
  return ((Number(m[1]) % 12) + (/pm/i.test(m[3]) ? 12 : 0)) * 60 + Number(m[2]);
}

/* 1796840000000 -> "2:15 PM" (Pacific) */
function clock(ms) {
  return new Date(Number(ms)).toLocaleTimeString("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit" });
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
  let date = validDate(url.searchParams.get("date") || "") ? url.searchParams.get("date") : today;
  const k = "key=" + encodeURIComponent(key);
  const link = (d, label) => '<a href="/orders?' + esc(k) + "&date=" + d + '">' + label + "</a>";

  /* Adding an order by hand, or removing one */
  let message = "", formValues = {};
  if (request.method === "POST") {
    const form = await request.formData();
    const action = String(form.get("action") || "");
    if (action === "prep") {
      /* A cheesecake or treat finished (or undone) for a pickup date */
      const pd = String(form.get("prepdate") || ""), item = String(form.get("item") || "").slice(0, 200), change = String(form.get("change") || "");
      if (validDate(pd) && item) {
        await prepTable(env);
        if (change === "up") {
          await env.DB.prepare("INSERT INTO prep (date, item, done) VALUES (?, ?, 1) ON CONFLICT (date, item) DO UPDATE SET done = done + 1").bind(pd, item).run();
        } else if (change === "all") {
          await env.DB.prepare("INSERT INTO prep (date, item, done) VALUES (?, ?, 999) ON CONFLICT (date, item) DO UPDATE SET done = 999").bind(pd, item).run();
        } else {
          await env.DB.prepare("DELETE FROM prep WHERE date = ? AND item = ?").bind(pd, item).run();
        }
      }
      return Response.redirect(url.origin + "/orders?" + k + "&date=" + date + "#prep-cake", 303);
    }
    if (action === "status") {
      /* Mark paid / picked up (delivered), or undo. Orders saved before details were kept get a small row. */
      const t = String(form.get("token") || ""), field = form.get("field") === "paid" ? "paid_at" : "done_at";
      const on = form.get("value") === "on" ? Date.now() : null;
      if (validToken(t)) {
        const r = await env.DB.prepare("UPDATE orders SET " + field + " = ? WHERE token = ?").bind(on, t).run();
        if (!r.meta.changes) {
          const g = (n, m) => String(form.get(n) || "").slice(0, m);
          await env.DB.prepare("INSERT OR IGNORE INTO orders (token, kind, date, time, sort, fulfillment, name, created_at, " + field + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .bind(t, g("kind", 5) === "hot" ? "hot" : "cake", date, g("time", 20), labelMinutes(g("time", 20)), g("fulfillment", 20) || "Pickup", g("name", 100), Date.now(), on).run();
        }
      }
      return Response.redirect(url.origin + "/orders?" + k + "&date=" + date + "#o-" + t.slice(0, 12), 303);
    }
    if (action === "remove") {
      const t = String(form.get("token") || "");
      if (validToken(t)) {
        await deleteOrder(env, t);
        await env.DB.prepare("DELETE FROM hot_boxes WHERE token = ?").bind(t).run();
        message = '<p class="msg ok">Order removed. Its time (or tamale boxes) is open again.</p>';
      }
    } else if (action === "add") {
      const r = await addManualOrder(env, form);
      formValues = r.values;
      if (r.ok) { date = r.values.date; formValues = {}; message = '<p class="msg ok">Order added for ' + esc(r.values.name) + ".</p>"; }
      else message = '<p class="msg err">' + esc(r.error) + "</p>";
    }
  }

  const cards = await dayOrders(env, date);
  const tomorrow = shiftDate(date, 1);
  const next = await dayOrders(env, tomorrow);
  await prepTable(env);
  const prepDone = {};
  (await env.DB.prepare("SELECT item, done FROM prep WHERE date = ?").bind(tomorrow).all()).results.forEach((r) => { prepDone[r.item] = r.done; });
  await env.DB.prepare("DELETE FROM prep WHERE date < ?").bind(shiftDate(today, -ORDER_KEEP_DAYS)).run();
  const cakes = cards.filter((c) => c.kind === "cake"), hots = cards.filter((c) => c.kind === "hot");
  const boxes = hots.reduce((n, c) => n + (Number(c.boxes) || 0), 0);
  const deliveries = cards.filter((c) => c.fulfillment === "Delivery").length;
  const dayName = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "short", day: "numeric" });
  /* One section per kind of food: what goes out on the chosen day, then what to prep for the next day */
  const money = (t) => Number(String(t || "").replace(/[^0-9.]/g, "")) || 0;
  const section = (title, todays, tomorrows, isHot) => {
    const fin = (c) => !!(c.paid_at && c.done_at);
    const ordered = todays.filter((c) => !fin(c)).concat(todays.filter(fin));
    const done = todays.filter((c) => c.done_at).length;
    const owed = todays.filter((c) => !c.paid_at).reduce((n, c) => n + money(c.total), 0);
    const unknown = todays.filter((c) => !c.paid_at && !money(c.total)).length;
    const status = todays.length ? '<p class="status">' + done + " of " + todays.length + " picked up or delivered &middot; " +
      (owed || unknown ? "<strong>$" + (Math.round(owed * 100) / 100) + "</strong> still unpaid" + (unknown ? " (+" + unknown + " without a total)" : "") : "all paid") + "</p>" : "";
    return '<section class="kind"><h3>' + esc(title) + "</h3>" +
      '<h4 class="out">Pickups and deliveries ' + (date === today ? "today" : "") + " &middot; " + esc(dayName(date)) + "</h4>" + status +
      (todays.length ? ordered.map(card).join("") : '<p class="muted">None.</p>') +
      '<h4 class="prep">Prep for ' + (date === today ? "tomorrow\'s" : "next day\'s") + " orders &middot; " + esc(dayName(tomorrow)) + "</h4>" +
      prepHtml(tomorrows, isHot, isHot ? null : { k: k, viewDate: date, prepDate: tomorrow, done: prepDone }) + "</section>";
  };

  const card = (c) => {
    const lines = [];
    if (c.phone) lines.push('Phone: <a href="tel:' + esc(c.phone) + '">' + esc(c.phone) + "</a>");
    if (c.email) lines.push('Email: <a href="mailto:' + esc(c.email) + '">' + esc(c.email) + "</a>");
    if (c.fulfillment === "Delivery" && c.address) lines.push('Deliver to: <a href="https://maps.google.com/?q=' + esc(encodeURIComponent(c.address)) + '" target="_blank">' + esc(c.address) + "</a>");
    if (c.payment) lines.push("Payment: " + esc(c.payment) + (c.total ? " &middot; Total " + esc(c.total) : ""));
    else if (c.total) lines.push("Total: " + esc(c.total));
    if (c.boxes && c.kind === "hot") lines.push("Boxes: " + esc(c.boxes));
    const isDel = c.fulfillment === "Delivery", doneWord = isDel ? "Delivered" : "Picked up";
    const badges = (c.paid_at ? '<span class="b paid">&check; Paid ' + esc(clock(c.paid_at)) + "</span>" : "") +
      (c.done_at ? '<span class="b done">&check; ' + doneWord + " " + esc(clock(c.done_at)) + "</span>" : "") +
      (c.done_at && !c.paid_at ? '<span class="b unpaid">Unpaid</span>' : "");
    const btn = (field, isOn, label, undo) =>
      '<form method="POST" action="/orders?' + esc(k) + "&date=" + date + '">' +
      '<input type="hidden" name="action" value="status"><input type="hidden" name="token" value="' + esc(c.token) + '">' +
      '<input type="hidden" name="field" value="' + field + '"><input type="hidden" name="value" value="' + (isOn ? "off" : "on") + '">' +
      '<input type="hidden" name="kind" value="' + esc(c.kind || "cake") + '"><input type="hidden" name="time" value="' + esc(c.time || "") + '">' +
      '<input type="hidden" name="fulfillment" value="' + esc(c.fulfillment || "Pickup") + '"><input type="hidden" name="name" value="' + esc(c.name || "") + '">' +
      '<button class="' + (isOn ? "undo" : "mark") + '">' + (isOn ? undo : label) + "</button></form>";
    const finished = c.paid_at && c.done_at;
    return '<div class="o' + (finished ? " fin" : "") + '" id="o-' + esc(String(c.token).slice(0, 12)) + '"><div class="oh"><span class="t">' + esc(c.time || "") + '</span>' +
      '<span class="tag ' + (isDel ? "del" : "pick") + '">' + esc(c.fulfillment || "Pickup") + "</span>" +
      "<strong>" + esc(c.name || "") + '</strong><span class="badges">' + badges + "</span></div>" +
      (c.items ? '<pre class="items">' + esc(c.items) + "</pre>" : (c.manual ? "" : '<p class="muted">Placed before order details were saved: see the order email.</p>')) +
      (lines.length ? '<p class="meta">' + lines.join("<br>") + "</p>" : "") +
      (c.notes ? '<p class="notes">Notes: ' + esc(c.notes) + "</p>" : "") +
      (c.manual ? '<p class="muted small">Added by hand</p>' : "") +
      '<div class="acts">' + (smsLink(c) ? '<a class="txt" href="' + esc(smsLink(c)) + '">&#128172; Text confirmation</a>' : "") +
        btn("paid", !!c.paid_at, "Mark paid", "Undo paid") +
        btn("done", !!c.done_at, "Mark " + doneWord.toLowerCase(), "Undo " + doneWord.toLowerCase()) + "</div>" +
      '<form method="POST" action="/orders?' + esc(k) + "&date=" + date + '" class="rm" onsubmit="return confirm(\'Remove this order? Its time will open up for other customers.\')">' +
      '<input type="hidden" name="action" value="remove"><input type="hidden" name="token" value="' + esc(c.token) + '">' +
      '<button class="link">Remove order</button></form></div>';
  };

  /* The next 7 days at a glance */
  const week = [];
  for (let i = 0; i < 7; i++) week.push(shiftDate(today, i));
  /* Count each order once, whether it has a booked time, tamale boxes, saved details, or all three */
  /* The month shown in the calendar picker (?month=YYYY-MM, else the chosen date's month) */
  const month = /^\d{4}-\d{2}$/.test(url.searchParams.get("month") || "") ? url.searchParams.get("month") : date.slice(0, 7);
  const monthStart = month + "-01";
  const monthEnd = shiftDate(shiftDate(monthStart, 32).slice(0, 7) + "-01", -1);
  const from = monthStart < week[0] ? monthStart : week[0];
  const to = shiftDate(monthEnd > week[6] ? monthEnd : week[6], 1);
  const toks = {};
  const addTok = (rows) => rows.results.forEach((r) => { (toks[r.date] = toks[r.date] || new Set()).add(r.t); });
  addTok(await env.DB.prepare("SELECT date, token AS t FROM bookings WHERE date >= ? AND date <= ? AND status = 'booked' AND instr(token, '-') = 0").bind(from, to).all());
  addTok(await env.DB.prepare("SELECT DISTINCT date, token AS t FROM hot_boxes WHERE date >= ? AND date <= ? AND status = 'booked'").bind(from, to).all());
  addTok(await env.DB.prepare("SELECT date, token AS t FROM orders WHERE date >= ? AND date <= ?").bind(from, to).all());
  const cnt = {};
  Object.keys(toks).forEach((d) => { cnt[d] = toks[d].size; });
  /* Deliveries per day: a booked delivery holds extra rows (token-1, ...); saved details say "Delivery" */
  const dels = {};
  const addDel = (rows) => rows.results.forEach((r) => { (dels[r.date] = dels[r.date] || new Set()).add(r.t); });
  addDel(await env.DB.prepare("SELECT DISTINCT date, substr(token, 1, instr(token, '-') - 1) AS t FROM bookings WHERE date >= ? AND date <= ? AND status = 'booked' AND instr(token, '-') > 0").bind(from, to).all());
  addDel(await env.DB.prepare("SELECT date, token AS t FROM orders WHERE date >= ? AND date <= ? AND fulfillment = 'Delivery'").bind(from, to).all());
  const delCnt = {};
  Object.keys(dels).forEach((d) => { delCnt[d] = dels[d].size; });
  /* A day is a prep day when the next day has orders */
  /* Month calendar: same colors as the week view */
  const shiftMonth = (m, n) => { const d = new Date(m + "-01T12:00:00Z"); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); };
  const lead = new Date(monthStart + "T12:00:00Z").getUTCDay();
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push('<span class="c blank"></span>');
  for (let d = monthStart; d <= monthEnd; d = shiftDate(d, 1)) {
    const prepFor = cnt[shiftDate(d, 1)] || 0;
    cells.push('<a class="c' + (cnt[d] ? " has" : "") + (prepFor ? " prepday" : "") + (d === date ? " on" : "") + (d === today ? " today" : "") +
      '" href="/orders?' + esc(k) + "&date=" + d + '" title="' + (cnt[d] || 0) + " order(s)" + (prepFor ? ", prep for " + prepFor : "") + '">' +
      Number(d.slice(8)) + (cnt[d] ? "<i>" + cnt[d] + "</i>" : "") +
      (delCnt[d] ? '<u class="truck" title="' + delCnt[d] + ' deliver' + (delCnt[d] === 1 ? "y" : "ies") + '">&#128666;</u>' : "") + "</a>");
  }
  const monthLabel = new Date(monthStart + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" });
  const mlink = (m, label) => '<a href="/orders?' + esc(k) + "&date=" + date + "&month=" + m + '#cal">' + label + "</a>";
  const calHtml = '<details class="cal" id="cal"' + (url.searchParams.get("month") ? " open" : "") + "><summary>&#128197; Pick a date (month calendar)</summary>" +
    '<div class="mhead">' + mlink(shiftMonth(month, -1), "&larr;") + "<strong>" + esc(monthLabel) + "</strong>" + mlink(shiftMonth(month, 1), "&rarr;") + "</div>" +
    '<div class="grid">' + ["S", "M", "T", "W", "T", "F", "S"].map((w) => '<span class="wd">' + w + "</span>").join("") + cells.join("") + "</div>" +
    '<p class="legend"><span class="sw sw-o"></span> number = orders that day &nbsp; <span class="sw sw-p"></span> prep day &nbsp; &#128666; deliveries</p></details>';
  const weekHtml = '<div class="week">' + week.map((d) => {
    const label = new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
    const prepFor = cnt[shiftDate(d, 1)] || 0;
    return '<a class="day' + (d === date ? " on" : "") + (cnt[d] ? " has" : "") + (prepFor ? " prepday" : "") + '" href="/orders?' + esc(k) + "&date=" + d + '">' + esc(label) +
      "<b>" + (cnt[d] || 0) + "</b>" +
      (delCnt[d] ? '<span class="dl">&#128666; ' + delCnt[d] + " deliver" + (delCnt[d] === 1 ? "y" : "ies") + "</span>" : "") +
      (prepFor ? '<span class="pl">Prep ' + prepFor + "</span>" : "") + "</a>";
  }).join("") + '</div><p class="legend"><span class="sw sw-o"></span> orders that day &nbsp; <span class="sw sw-p"></span> prep day (orders the next day) &nbsp; &#128666; deliveries</p>';

  const body =
    '<p class="nav">' + link(shiftDate(date, -1), "&larr; Previous day") + (date !== today ? " &middot; " + link(today, "Today") : "") +
      " &middot; " + link(shiftDate(date, 1), "Next day &rarr;") + "</p>" +
    calHtml +
    weekHtml +
    message +
    "<h2>" + esc(longDate(date)) + (date === today ? " (today)" : "") + "</h2>" +
    '<p class="sum">' + cakes.length + " cake order" + (cakes.length === 1 ? "" : "s") +
      (hots.length ? " &middot; " + hots.length + " tamale order" + (hots.length === 1 ? "" : "s") + " (" + boxes + " box" + (boxes === 1 ? "" : "es") + ")" : "") +
      (deliveries ? " &middot; " + deliveries + " deliver" + (deliveries === 1 ? "y" : "ies") : "") + "</p>" +
    (CAKE_LIMITS[date] ? '<p class="cap">Cheesecake limit: <strong>' + (await cakesUsed(env, date)) + " of " + CAKE_LIMITS[date] + "</strong> booked" +
      ((await cakesUsed(env, date)) >= CAKE_LIMITS[date] ? " &middot; <strong>Full</strong>, no more cheesecake orders" : "") + "</p>" : "") +
    routeHtml(cards.filter((c) => c.fulfillment === "Delivery"), date === today) +
    section("Cheesecakes and treats", cakes, next.filter((c) => c.kind === "cake"), false) +
    section("Hot food (tamales)", hots, next.filter((c) => c.kind === "hot"), true) +
    addForm(k, date, formValues, message) +
    '<p class="foot"><a href="/admin?' + esc(k) + '">Booked times and Release buttons</a> &middot; <a href="#" onclick="print();return false">Print this day</a></p>';

  return page("Orders", '<style>body{max-width:44rem}h2{margin:1.25rem 0 .25rem}h3{margin:1.5rem 0 .5rem;color:#8a6d1f}' +
    ".nav a,.foot a{color:#202b5e}.pick{margin:.5rem 0 1rem}.pick input{font:inherit;padding:.4rem}" +
    ".week{display:flex;flex-wrap:wrap;gap:.4rem;margin:.5rem 0}.day{flex:1 1 5.5rem;border:1px solid #dcdfea;border-radius:4px;padding:.4rem .5rem;" +
    "text-decoration:none;color:#555;font-size:.85rem;text-align:center}.day b{display:block;font-size:1.2rem;color:#999}.day.has b{color:#202b5e}" +
    "details.cal{margin:.6rem 0 1rem;border:1px solid #dcdfea;border-radius:4px;padding:.5rem .75rem}details.cal summary{cursor:pointer;color:#202b5e;font-weight:600}" +
    ".mhead{display:flex;justify-content:space-between;align-items:center;margin:.6rem 0}.mhead a{text-decoration:none;font-size:1.3rem;padding:0 .6rem;color:#202b5e}" +
    ".grid{display:grid;grid-template-columns:repeat(7,1fr);gap:.25rem}.wd{text-align:center;font-size:.75rem;color:#888}" +
    ".c{position:relative;text-align:center;padding:.45rem 0 .55rem;border:1px solid #eceef4;border-radius:4px;text-decoration:none;color:#555;font-size:.9rem}" +
    ".c.blank{border:0}.c.has{color:#202b5e;font-weight:600;border-color:#202b5e}.c i{position:absolute;right:3px;bottom:1px;font-style:normal;font-size:.62rem;color:#202b5e}" +
    ".c.prepday{background:#fbeccb;border-color:#c9a14a}.c.on{box-shadow:0 0 0 2px #202b5e inset}.c.today{text-decoration:underline}" +
    ".c .truck{position:absolute;left:2px;top:0;font-size:.7rem;text-decoration:none}.dl{display:block;font-size:.72rem;font-weight:600;color:#1f3f8a;margin-top:.1rem}" +
    ".deliv{border:1px solid #9fb6e6;background:#f1f5fd;border-radius:4px;padding:.6rem .9rem;margin:.8rem 0}.dh{margin:0 0 .3rem;font-weight:600;color:#1f3f8a}" +
    ".deliv ol{margin:.2rem 0;padding-left:1.3rem}.deliv li{margin:.35rem 0;font-size:.95rem}.deliv a{color:#202b5e}.k{font-size:.72rem;background:#fbeccb;padding:0 .3rem;border-radius:3px}" +
    ".route{display:inline-block;margin-top:.3rem;font-weight:600}" +
    ".day.on{border-color:#202b5e;background:#f2f4fa}.day.prepday{background:#fbeccb;border-color:#c9a14a}.day.prepday.on{box-shadow:0 0 0 2px #202b5e inset}" +
    ".pl{display:block;font-size:.72rem;font-weight:600;color:#6b5114;margin-top:.1rem}.legend{font-size:.8rem;color:#666;margin:.2rem 0 .6rem}" +
    ".sw{display:inline-block;width:.8rem;height:.8rem;border-radius:2px;vertical-align:-1px;border:1px solid #dcdfea}.sw-o{background:#fff;border-color:#202b5e}.sw-p{background:#fbeccb;border-color:#c9a14a}" +
    ".sum{color:#555}.o{border:1px solid #dcdfea;border-left:4px solid #c9a14a;border-radius:4px;padding:.75rem 1rem;margin:.6rem 0}" +
    ".oh{display:flex;gap:.6rem;align-items:center;flex-wrap:wrap}.t{font-weight:600;min-width:5rem}.tag{font-size:.75rem;padding:.1rem .45rem;border-radius:3px;background:#eef0f6}" +
    ".tag.del{background:#fbeccb}.items{white-space:pre-wrap;font:inherit;margin:.5rem 0;background:#fafafa;padding:.5rem .6rem;border-radius:3px}" +
    ".meta{margin:.25rem 0;font-size:.95rem}.meta a{color:#202b5e}.notes{margin:.25rem 0;font-style:italic}.muted{color:#888}" +
    ".kind{margin-top:1.5rem;padding-top:.5rem;border-top:2px solid #202b5e}h4{margin:1.1rem 0 .4rem;font-size:1rem;padding:.35rem .6rem;border-radius:3px}" +
    "h4.out{background:#eef0f6;color:#202b5e}h4.prep{background:#fbeccb;color:#6b5114}.prep-box{border:1px dashed #c9a14a;border-radius:4px;padding:.5rem .9rem;margin:.5rem 0}" +
    ".prep-head{margin:.2rem 0;font-weight:600}.prep-box ul{margin:.3rem 0;padding-left:1.2rem}.prep-list{font-size:.9rem;color:#555}" +
    ".oh .badges{margin-left:auto;display:flex;gap:.3rem;flex-wrap:wrap;justify-content:flex-end}.b{font-size:.75rem;padding:.15rem .45rem;border-radius:3px;font-weight:600;white-space:nowrap}" +
    ".b.paid{background:#dcf1e1;color:#1d6b33}.b.done{background:#dde7fa;color:#1f3f8a}.b.unpaid{background:#fbeccb;color:#7a5a10}" +
    ".acts{display:flex;gap:.5rem;flex-wrap:wrap;margin-top:.6rem;align-items:center}.acts a.txt{font-size:.85rem;padding:.4rem .8rem;border-radius:4px;background:#1d6b33;color:#fff;text-decoration:none;font-weight:600}.acts button{font-size:.85rem;padding:.4rem .8rem}.acts button.undo{background:#fff;color:#202b5e;border:1px solid #202b5e}" +
    ".o.fin{opacity:.55}.o.fin:hover{opacity:1}.status{margin:.2rem 0 .5rem;font-size:.95rem}" +
    "ul.todo{list-style:none;padding:0}ul.todo li{display:flex;gap:.5rem;align-items:center;justify-content:space-between;padding:.45rem 0;border-bottom:1px solid #f0e6cc}" +
    "ul.todo li:last-child{border-bottom:0}ul.todo li.is-done .what{color:#1d6b33;text-decoration:line-through}.pb{display:flex;gap:.35rem;flex-wrap:wrap;justify-content:flex-end}" +
    ".pb button{font-size:.8rem;padding:.3rem .6rem}.pb button.undo{background:#fff;color:#202b5e;border:1px solid #202b5e}.prog{font-weight:400;color:#6b5114;font-size:.9rem;margin-left:.4rem}.part{color:#6b5114;font-size:.85rem}" +
    ".cap{background:#f6efe0;border-left:4px solid #c9a14a;padding:.4rem .7rem;border-radius:3px}" +
    ".msg{padding:.6rem .8rem;border-radius:4px}.msg.ok{background:#e7f4ea}.msg.err{background:#fbe3e3}.small{font-size:.85rem;margin:.25rem 0}" +
    ".rm{margin-top:.4rem}button.link{background:none;color:#a33;padding:0;font-size:.85rem;text-decoration:underline}" +
    "details.add{margin:2rem 0;border:1px solid #dcdfea;border-radius:4px;padding:.75rem 1rem}details.add summary{cursor:pointer;font-weight:600;color:#202b5e}" +
    ".add label{display:block;margin:.7rem 0 .2rem;font-size:.9rem}.add input,.add select,.add textarea{font:inherit;width:100%;box-sizing:border-box;padding:.45rem;border:1px solid #c5c9d8;border-radius:3px}" +
    ".add .row{display:flex;gap:.75rem}.add .row>div{flex:1}.add .chk{display:flex;gap:.5rem;align-items:center;margin-top:.8rem}.add .chk input{width:auto}.add button{margin-top:1rem}" +
    "@media print{.nav,.pick,.cal,.legend,.week,.foot,.rm,.acts,.pb,details.add,.msg{display:none}.o{break-inside:avoid}}</style>" + body);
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
