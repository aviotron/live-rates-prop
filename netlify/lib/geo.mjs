// Reverse geocoding with OpenStreetMap's Nominatim (one call per lookup, so well within its policy).
export async function placeName(lat, lng, fetchImpl, zoom = 14) {
  try {
    const res = await fetchImpl(
      `https://nominatim.openstreetmap.org/reverse?format=json&zoom=${zoom}&accept-language=en&lat=${lat}&lon=${lng}`,
      { headers: { "user-agent": "live-rates-prop/1.0 (Netlify function)", accept: "application/json" }, signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) return "";
    const d = await res.json();
    return String(d.display_name || "").replace(/[<>]/g, "").slice(0, 160);
  } catch { return ""; }
}
