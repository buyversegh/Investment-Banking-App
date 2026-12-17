const RATE_URL = "https://api.frankfurter.dev/v2/rate/USD/GHS";
const CACHE_DURATION_MS = 15 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8000;

export function createUsdGhsRateService({ fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  let cachedRate = null;
  let cacheExpiresAt = 0;
  let pendingRequest = null;

  return async function getUsdGhsRate() {
    const requestTime = now();
    if (cachedRate && requestTime < cacheExpiresAt) return { ...cachedRate };
    if (pendingRequest) return pendingRequest;

    pendingRequest = (async () => {
      const response = await fetchImpl(RATE_URL, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      if (!response.ok) {
        throw new Error(`Reference-rate service returned HTTP ${response.status}.`);
      }

      const data = await response.json();
      const dateTimestamp = typeof data?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(data.date)
        ? Date.parse(`${data.date}T00:00:00.000Z`)
        : NaN;
      const validDate = Number.isFinite(dateTimestamp)
        && new Date(dateTimestamp).toISOString().slice(0, 10) === data.date;
      if (data?.base !== "USD" || data?.quote !== "GHS"
        || !Number.isFinite(data?.rate) || data.rate <= 0 || !validDate) {
        throw new Error("Reference-rate service returned an invalid USD/GHS quote.");
      }

      cachedRate = { base: "USD", quote: "GHS", rate: data.rate, date: data.date };
      cacheExpiresAt = now() + CACHE_DURATION_MS;
      return { ...cachedRate };
    })();

    try {
      return await pendingRequest;
    } finally {
      pendingRequest = null;
    }
  };
}

export const getUsdGhsRate = createUsdGhsRateService();

export function registerExchangeRateRoute(app) {
  app.get("/api/exchange-rates/usd-ghs", async (_req, res) => {
    try {
      const rate = await getUsdGhsRate();
      res.set("Cache-Control", "public, max-age=900");
      res.json(rate);
    } catch (error) {
      console.error("Could not retrieve the USD/GHS reference rate.", error);
      res.status(502).json({ error: "The current USD/GHS reference rate is unavailable." });
    }
  });
}
