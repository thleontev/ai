// Fixed origin, read-only endpoints; query analytics POST does not mutate site.
const BASE = "https://api.webmaster.yandex.net/v4";
const clean = v => typeof v === "string" && v.trim() && !/^(?:null$|undefined$|\{env:)/.test(v.trim()) ? v.trim() : null;
export function createWebmasterClient({token, hostId, fetchImpl = globalThis.fetch, timeoutMs = 15000} = {}) {
  token = clean(token);
  hostId = clean(hostId);
  let blocked = false;
  let identity;
  async function request(path, body) {
    if (!token || !hostId) throw new Error("Webmaster: configure WEBMASTER_OAUTH_TOKEN and WEBMASTER_HOST_ID locally.");
    if (blocked) throw new Error("Webmaster: paused after HTTP 429; respect quota.");
    let res;
    try {
      res = await fetchImpl(BASE + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {Authorization: "OAuth " + token, Accept: "application/json", ...(body === undefined ? {} : {"Content-Type":"application/json; charset=UTF-8"})},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
        redirect: "error", signal: AbortSignal.timeout(timeoutMs)
      });
    } catch { throw new Error("Webmaster: network, redirect or timeout error."); }
    if (!res.ok) {
      if (res.status === 429) blocked = true;
      throw new Error("Webmaster: HTTP " + res.status + ". Check permissions, verification, data availability or quota.");
    }
    let data;
    try { data = await res.json(); } catch { throw new Error("Webmaster: invalid JSON response."); }
    if (!data || typeof data !== "object" || Array.isArray(data) || data.error_code) throw new Error("Webmaster: invalid API response.");
    return data;
  }
  async function discover() {
    const user = await request("/user");
    const uid = String(user.user_id ?? "");
    if (!/^\d+$/.test(uid) || (typeof user.user_id === "number" && !Number.isSafeInteger(user.user_id))) throw new Error("Webmaster: invalid user ID.");
    const {hosts} = await request("/user/" + uid + "/hosts");
    if (!Array.isArray(hosts)) throw new Error("Webmaster: invalid hosts response.");
    const host = hosts.find(h => h.host_id === hostId && h.verified === true);
    if (!host) throw new Error("Webmaster: configured host is not verified for this account.");
    return {path: "/user/" + uid + "/hosts/" + encodeURIComponent(hostId), host_id: hostId, site_url: host.ascii_host_url ?? null};
  }
  async function scope() {
    if (blocked) throw new Error("Webmaster: paused after HTTP 429; respect quota.");
    if (!identity) {
      identity = discover().catch(e => { identity = undefined; throw e; });
    }
    return identity;
  }
  async function read(suffix) {
    const h = await scope();
    return {host_id: h.host_id, fetched_at: new Date().toISOString(), data: await request(h.path + suffix)};
  }
  async function analytics({text_indicator = "QUERY", region_ids = [], device_type_indicator = "ALL", offset = 0, limit = 20} = {}) {
    if (!["QUERY","URL"].includes(text_indicator) || !["ALL","DESKTOP","MOBILE_AND_TABLET","MOBILE","TABLET"].includes(device_type_indicator)
      || !Array.isArray(region_ids) || region_ids.length > 20 || !region_ids.every(x => Number.isSafeInteger(x) && x > 0)
      || !Number.isInteger(offset) || offset < 0 || offset > 2147483647 || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("Webmaster: invalid analytics parameters.");
    const h = await scope();
    const body = {text_indicator, device_type_indicator, search_location:"WEB_LOCATION", offset, limit, ...(region_ids.length ? {region_ids} : {})};
    const data = await request(h.path + "/query-analytics/list", body);
    const rows = data.text_indicator_to_statistics;
    if (!Array.isArray(rows) || !Number.isSafeInteger(data.count) || data.count < 0) throw new Error("Webmaster: invalid analytics response.");
    return {host_id: h.host_id, fetched_at: new Date().toISOString(), parameters: body, count: data.count,
      next_offset: rows.length && offset + rows.length < data.count ? offset + rows.length : null,
      incomplete: rows.length === 0 && offset < data.count,
      rows};
  }
  return {
    status: async () => { const h = await scope(); return {host_id:h.host_id, site_url:h.site_url, verified:true}; },
    summary: () => read("/summary"),
    diagnostics: () => read("/diagnostics"),
    indexingHistory: () => read("/indexing/history"),
    inSearchHistory: () => read("/search-urls/in-search/history"),
    analytics
  };
}
