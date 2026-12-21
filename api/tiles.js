// Midl: map tile proxy. Fetches Geoapify map tiles with the server-only key (GEOAPIFY_KEY),
// so the key never reaches the browser. Vercel's edge cache keeps tiles, so repeat views are free.

const STYLE = "osm-bright";
const WINDOW_MS = 60 * 1000;
const LIMIT_PER_MIN = 600; // a map view loads ~20-40 tiles, so this allows lots of panning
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

const int = (v, min, max) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error("bad tile");
  return n;
};

export default async function handler(req, res) {
  const key = process.env.GEOAPIFY_KEY;
  if (!key) return res.status(500).json({ error: "Server is missing GEOAPIFY_KEY." });
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed." });

  // Block other websites from using our tiles (images send a Referer, not an Origin).
  const ref = req.headers.referer;
  if (ref) {
    try {
      if (new URL(ref).host !== req.headers.host) return res.status(403).json({ error: "Not allowed." });
    } catch {
      return res.status(403).json({ error: "Not allowed." });
    }
  }

  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  if (rateLimited(ip)) return res.status(429).json({ error: "Too many requests." });

  let z, x, y;
  try {
    z = int(req.query.z, 0, 20);
    const max = 2 ** z - 1;
    x = int(req.query.x, 0, max);
    y = int(req.query.y, 0, max);
  } catch {
    return res.status(400).json({ error: "Bad request." });
  }

  try {
    const r = await fetch(`https://maps.geoapify.com/v1/tile/${STYLE}/${z}/${x}/${y}.png?apiKey=${encodeURIComponent(key)}`);
    if (!r.ok) return res.status(r.status).json({ error: "Tile failed." });
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader("Content-Type", r.headers.get("content-type") || "image/png");
    res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400");
    return res.status(200).send(buf);
  } catch {
    return res.status(502).json({ error: "Tile failed." });
  }
}
