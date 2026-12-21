// Midl: server-side proxy for Geoapify. The API key lives only here (GEOAPIFY_KEY),
// never in the browser. Supports: geocode, autocomplete, isoline, places, routematrix.

const BASE = "https://api.geoapify.com";
const MODES = new Set(["drive", "bicycle", "walk"]);

// ---- basic rate limit (per IP, per server instance) ----
const WINDOW_MS = 60 * 1000;
const LIMIT_PER_MIN = 60;
const hits = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const rec = hits.get(ip);
  if (!rec || now - rec.start > WINDOW_MS) {
    hits.set(ip, { start: now, count: 1 });
    if (hits.size > 5000) hits.clear();
    return false;
  }
  rec.count += 1;
  return rec.count > LIMIT_PER_MIN;
}

// ---- small in-memory cache (per server instance) ----
const CACHE_MS = 60 * 60 * 1000;
const cache = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.time > CACHE_MS) {
    cache.delete(key);
    return null;
  }
  return hit.data;
}

function cacheSet(key, data) {
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  cache.set(key, { time: Date.now(), data });
}

// ---- input checks ----
const num = (v, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error("bad number");
  return n;
};
const lat = (v) => num(v, -90, 90);
const lon = (v) => num(v, -180, 180);
const text = (v) => {
  const s = String(v || "").trim();
  if (!s || s.length > 200) throw new Error("bad text");
  return s;
};
const mode = (v) => {
  if (!MODES.has(v)) throw new Error("bad mode");
  return v;
};

// Build the Geoapify URL for a GET request, from a fixed list of allowed params only.
function buildUrl(q, key) {
  const p = new URLSearchParams();
  let path;
  switch (q.type) {
    case "geocode":
      path = "/v1/geocode/search";
      p.set("text", text(q.text));
      p.set("limit", "1");
      break;
    case "autocomplete":
      path = "/v1/geocode/autocomplete";
      p.set("text", text(q.text));
      p.set("limit", "5");
      if (q.lat != null && q.lon != null) p.set("bias", `proximity:${lon(q.lon)},${lat(q.lat)}`);
      break;
    case "isoline":
      path = "/v1/isoline";
      p.set("lat", lat(q.lat));
      p.set("lon", lon(q.lon));
      p.set("type", "time");
      p.set("mode", mode(q.mode));
      p.set("range", String(Math.round(num(q.minutes, 1, 60)) * 60));
      break;
    case "places": {
      path = "/v2/places";
      const [minX, minY, maxX, maxY] = String(q.rect || "").split(",");
      p.set("categories", "catering.restaurant");
      p.set("filter", `rect:${lon(minX)},${lat(minY)},${lon(maxX)},${lat(maxY)}`);
      p.set("bias", `proximity:${lon(q.lon)},${lat(q.lat)}`);
      p.set("limit", "200");
      break;
    }
    default:
      throw new Error("bad type");
  }
  // Round-trip without the key so the cache key never contains it.
  const cacheKey = `${path}?${p.toString()}`;
  p.set("apiKey", key);
  return { url: `${BASE}${path}?${p.toString()}`, cacheKey };
}

// Route matrix: one source, up to 30 targets.
function buildMatrix(body) {
  const b = typeof body === "string" ? JSON.parse(body) : body || {};
  const src = b.sources?.[0]?.location;
  const targets = Array.isArray(b.targets) ? b.targets : [];
  if (!src || targets.length < 1 || targets.length > 30) throw new Error("bad matrix");
  return {
    mode: mode(b.mode),
    sources: [{ location: [lon(src[0]), lat(src[1])] }],
    targets: targets.map((t) => ({ location: [lon(t.location?.[0]), lat(t.location?.[1])] })),
  };
}

export default async function handler(req, res) {
  const key = process.env.GEOAPIFY_KEY;
  if (!key) return res.status(500).json({ error: "Server is missing GEOAPIFY_KEY." });

  // Only accept calls from this site's own pages.
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) return res.status(403).json({ error: "Not allowed." });
    } catch {
      return res.status(403).json({ error: "Not allowed." });
    }
  }

  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  if (rateLimited(ip)) return res.status(429).json({ error: "Too many requests. Wait a minute and try again." });

  try {
    if (req.method === "POST" && req.query.type === "routematrix") {
      const payload = buildMatrix(req.body);
      const cacheKey = `matrix:${JSON.stringify(payload)}`;
      const cached = cacheGet(cacheKey);
      if (cached) return res.status(200).json(cached);
      const r = await fetch(`${BASE}/v1/routematrix?apiKey=${encodeURIComponent(key)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json({ error: "Travel times failed." });
      cacheSet(cacheKey, data);
      return res.status(200).json(data);
    }

    if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed." });

    const { url, cacheKey } = buildUrl(req.query, key);
    let data = cacheGet(cacheKey);
    if (!data) {
      const r = await fetch(url);
      data = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json({ error: "Lookup failed." });
      cacheSet(cacheKey, data);
    }
    // Let Vercel's edge cache repeat lookups for a day, so they don't cost credits.
    res.setHeader("Cache-Control", "public, s-maxage=86400, stale-while-revalidate=3600");
    return res.status(200).json(data);
  } catch {
    return res.status(400).json({ error: "Bad request." });
  }
}
