// Reported deal prices: what buyers say they paid at registration. User-reported and
// unverified, so they're checked for sane ranges, flagged when far from asking or circle
// rates, and never carry names or contact details.
import { cellFor, parseCell, round, distanceKm, cleanText, CELL_DEG } from "./rates-core.mjs";

export const DEAL_LIMITS = {
  minGaj: 10, maxGaj: 50_000,
  minPrice: 50_000, maxPrice: 5_000_000_000,      // ₹50k to ₹500 Cr total
  minPerGaj: 300, maxPerGaj: { plot: 2_000_000, built: 5_000_000 },
  oldestYear: 2015,
};
export const DEALS_PER_SESSION_PER_DAY = 5;
export const DEAL_GAP_SECONDS = 20;               // between two reports from one session
export const MAX_DEALS_PER_CELL = 300;
export const DEAL_SUMMARY_KM = 1;                 // deals this close to a spot count for it

/** Strip anything that looks like contact details or a link from a free-text note. */
export function cleanNote(v) {
  let s = cleanText(v, 300);
  s = s.replace(/\S+@\S+\.\S+/g, " ")                       // emails
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ")             // links
    .replace(/(?:\+?\d[\d\s-]{6,}\d)/g, " ")                  // phone-like digit runs
    .replace(/\s+/g, " ").trim();
  return s.slice(0, 120);
}

/**
 * Validate a submitted deal. Returns {deal} or {error}. ctx.now in ms, ctx.today "YYYY-MM-DD" (IST).
 */
export function validateDeal(body, ctx) {
  if (!body || typeof body !== "object") return { error: "Send the deal details." };
  const lat = Number(body.lat), lng = Number(body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85 || Math.abs(lng) > 180) return { error: "The spot is missing." };
  // Rough India box: the map is for Indian plots.
  if (lat < 6 || lat > 37.5 || lng < 68 || lng > 97.5) return { error: "Deals can only be added for places in India." };
  const kind = body.kind === "built" ? "built" : body.kind === "plot" ? "plot" : null;
  if (!kind) return { error: "Say whether it was a plot or built-up property." };
  const price = Number(body.price), gaj = Number(body.gaj);
  const L = DEAL_LIMITS;
  if (!Number.isFinite(gaj) || gaj < L.minGaj || gaj > L.maxGaj) return { error: `Plot size should be between ${L.minGaj} and ${L.maxGaj.toLocaleString("en-IN")} gaj.` };
  if (!Number.isFinite(price) || price < L.minPrice || price > L.maxPrice) return { error: "Enter the total price in rupees (for example 2500000 for ₹25 lakh)." };
  const perGaj = price / gaj;
  if (perGaj < L.minPerGaj || perGaj > L.maxPerGaj[kind]) return { error: "That works out to an unlikely rate per gaj. Check the price and size." };
  const month = Number(body.month), year = Number(body.year);
  if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < L.oldestYear) return { error: `Pick the month and year of registration (${L.oldestYear} or later).` };
  const [ty, tm] = String(ctx.today).split("-").map(Number);
  if (year > ty || (year === ty && month > tm)) return { error: "The registration month can't be in the future." };
  return {
    deal: {
      lat: round(lat, 5), lng: round(lng, 5),
      price: Math.round(price), gaj: round(gaj, 1), perGaj: Math.round(perGaj),
      kind, month, year,
      locality: cleanText(body.locality, 80),
      note: cleanNote(body.note),
    },
  };
}

/**
 * Flags for a deal compared with nearby asking and circle rates (from the saved cell).
 * areas: the cell's saved areas [{lat,lng,minRate,maxRate,circleRate}].
 */
export function dealFlags(deal, areas) {
  const flags = [];
  let best = null, bestD = Infinity;
  for (const a of areas || []) {
    if (!Number.isFinite(a?.lat) || !Number.isFinite(a?.minRate)) continue;
    const d = distanceKm(deal.lat, deal.lng, a.lat, a.lng);
    if (d < bestD && d <= 2) { best = a; bestD = d; }
  }
  if (best) {
    const mid = (best.minRate + best.maxRate) / 2;
    const ratio = deal.perGaj / mid;
    if (ratio < 0.35 || (deal.kind === "plot" && ratio > 2.5) || ratio > 5) flags.push("far_from_asking");
    const c = best.circleRate;
    if (c && Number.isFinite(c.minPerGaj) && deal.kind === "plot" && deal.perGaj < c.minPerGaj * 0.8) flags.push("below_circle");
  }
  return flags;
}

/** Public shape of a deal: no session ids. */
export function publicDeal(d) {
  return { id: d.id, lat: d.lat, lng: d.lng, price: d.price, gaj: d.gaj, perGaj: d.perGaj, kind: d.kind, month: d.month, year: d.year, locality: d.locality, note: d.note, flags: d.flags || [], at: d.at };
}

/** Cells to read for deals around a point: its own and the eight around it. */
export function nearbyCells(lat, lng) {
  const [i, j] = cellFor(lat, lng).split("_").map(Number);
  const out = [];
  for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) out.push(`${i + di}_${j + dj}`);
  return out.filter(c => parseCell(c));
}

const median = xs => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
};

/** Summary of deals near a spot: plot deals without flags make the median. */
export function summariseDeals(deals, lat, lng, km = DEAL_SUMMARY_KM) {
  const near = (deals || []).filter(d => distanceKm(lat, lng, d.lat, d.lng) <= km);
  const clean = near.filter(d => d.kind === "plot" && !(d.flags || []).length);
  return {
    count: near.length,
    plotCount: near.filter(d => d.kind === "plot").length,
    flagged: near.filter(d => (d.flags || []).length).length,
    medianPerGaj: median(clean.map(d => d.perGaj)),
    medianCount: clean.length,
    km,
  };
}

/** Deals saved in the cell around a point and the eight around it, without session ids. */
export async function readDeals(store, lat, lng) {
  const lists = await Promise.all(nearbyCells(lat, lng).map(c => store.get(`deals/${c}`, { type: "json" })));
  return lists.flatMap(l => (Array.isArray(l?.deals) ? l.deals : [])).map(publicDeal);
}

export { CELL_DEG };
