/* easydsh | MIT */

// src/jwt.js
var MAX_TOKEN_LENGTH = 8 * 1024;
var MAX_JWKS_BYTES = 64 * 1024;
function normalizeIssuer(raw) {
  let value = String(raw ?? "").trim();
  if (value === "") throw new Error("teamDomain \u5FC5\u586B\uFF0C\u4F8B\u5982 https://your-team.cloudflareaccess.com");
  if (!value.includes("://") && value.includes(":") && (value.match(/:/g)?.length ?? 0) >= 2) {
    throw new Error("teamDomain \u5FC5\u987B\u662F DNS \u57DF\u540D\uFF0C\u4E0D\u80FD\u662F IP \u5730\u5740");
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && value.toLowerCase() !== "localhost" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(value)) {
    value = `${value}.cloudflareaccess.com`;
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("teamDomain \u5FC5\u987B\u662F\u6709\u6548\u7684 https \u5730\u5740");
  }
  if (url.protocol !== "https:") throw new Error("teamDomain \u5FC5\u987B\u4F7F\u7528 https");
  if (url.username !== "" || url.password !== "") throw new Error("teamDomain \u4E0D\u80FD\u5305\u542B\u7528\u6237\u540D\u6216\u5BC6\u7801");
  if (url.port !== "") throw new Error("teamDomain \u5FC5\u987B\u4F7F\u7528\u6807\u51C6 https \u7AEF\u53E3 443");
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (hostname.includes(":") || /^\d+(?:\.\d+){3}$/.test(hostname)) {
    throw new Error("teamDomain \u5FC5\u987B\u662F DNS \u57DF\u540D\uFF0C\u4E0D\u80FD\u662F IP \u5730\u5740");
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("teamDomain \u4E0D\u80FD\u662F loopback \u4E3B\u673A\u540D");
  }
  if (!hostname.includes(".")) throw new Error("teamDomain \u5FC5\u987B\u662F\u5B8C\u6574\u57DF\u540D\uFF08\u4F8B\u5982 your-team.cloudflareaccess.com\uFF09");
  return `https://${hostname}`;
}

// src/config.js
function isLoopbackHostname(hostname) {
  const value = (typeof hostname === "string" ? hostname.toLowerCase() : "").replace(/\.$/, "");
  return value === "localhost" || value.endsWith(".localhost") || value === "[::1]" || value === "::1" || /^127(?:\.\d{1,3}){3}$/.test(value);
}
function normalizePublicHostname(raw) {
  let value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "") throw new Error("publicHostname \u5FC5\u586B\uFF08\u4F8B\u5982 app.example.com\uFF09");
  if (value.includes("\\")) throw new Error("publicHostname \u4E0D\u80FD\u5305\u542B\u53CD\u659C\u6760");
  if (value.includes("://")) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error("publicHostname \u4E0D\u662F\u6709\u6548\u7684\u4E3B\u673A\u540D");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("publicHostname \u5FC5\u987B\u662F\u4E3B\u673A\u540D\u6216 http(s) \u7F51\u5740");
    }
    if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
      throw new Error("publicHostname \u53EA\u80FD\u5305\u542B\u4E3B\u673A\u540D\uFF0C\u4F8B\u5982 https://app.example.com");
    }
    if (parsed.pathname !== "/" && parsed.pathname !== "") {
      throw new Error("publicHostname \u5FC5\u987B\u4E0D\u5E26\u8DEF\u5F84\uFF0C\u4F8B\u5982 https://app.example.com");
    }
    let alternate;
    try {
      alternate = new URL(value.replace(/^[a-z][a-z0-9+.-]*:/i, parsed.protocol === "https:" ? "http:" : "https:"));
    } catch {
      throw new Error("publicHostname \u4E0D\u662F\u6709\u6548\u7684\u4E3B\u673A\u540D");
    }
    if (parsed.port !== "" || alternate.port !== "") {
      throw new Error("publicHostname \u5FC5\u987B\u662F\u4E0D\u5E26\u7AEF\u53E3\u3001\u8DEF\u5F84\u7684\u88F8\u4E3B\u673A\u540D");
    }
    value = parsed.hostname;
  }
  if (value.startsWith("[") || value.includes(":") && (value.match(/:/g)?.length ?? 0) >= 2) {
    throw new Error("publicHostname \u5FC5\u987B\u662F DNS \u57DF\u540D\uFF0C\u4E0D\u80FD\u662F IP \u5730\u5740");
  }
  if (value.includes("://") || /[\s/?#@*:\\]/.test(value)) {
    throw new Error("publicHostname \u5FC5\u987B\u662F\u4E0D\u5E26\u534F\u8BAE\u3001\u7AEF\u53E3\u3001\u8DEF\u5F84\u7684\u88F8\u4E3B\u673A\u540D");
  }
  let url;
  try {
    url = new URL(`http://${value}`);
  } catch {
    throw new Error("publicHostname \u4E0D\u662F\u6709\u6548\u7684\u4E3B\u673A\u540D");
  }
  if (url.port !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new Error("publicHostname \u5FC5\u987B\u662F\u4E0D\u5E26\u7AEF\u53E3\u3001\u8DEF\u5F84\u7684\u88F8\u4E3B\u673A\u540D");
  }
  const hostname = url.hostname;
  if (/^\d+(?:\.\d+){3}$/.test(hostname)) {
    throw new Error("publicHostname \u5FC5\u987B\u662F DNS \u57DF\u540D\uFF0C\u4E0D\u80FD\u662F IP \u5730\u5740");
  }
  if (isLoopbackHostname(hostname)) throw new Error("publicHostname \u4E0D\u80FD\u662F loopback \u4E3B\u673A\u540D");
  if (!hostname.includes(".") || hostname.endsWith(".")) {
    throw new Error("publicHostname \u5FC5\u987B\u662F\u5E26\u70B9\u7684\u5B8C\u6574\u57DF\u540D\uFF08\u4F8B\u5982 app.example.com\uFF09");
  }
  if (hostname.length > 253) throw new Error("publicHostname \u8FC7\u957F\uFF08\u57DF\u540D\u4E0A\u9650 253 \u4E2A\u5B57\u7B26\uFF09");
  const labels = hostname.split(".");
  if (labels.some((label) => label.length === 0 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
    throw new Error("publicHostname \u5305\u542B\u65E0\u6548\u7684 DNS \u6807\u7B7E\uFF08\u4E0D\u5141\u8BB8\u524D\u5BFC\u70B9\u3001\u8FDE\u7EED\u70B9\u3001\u7A7A\u6807\u7B7E\u6216\u8D85\u957F\u6807\u7B7E\uFF09");
  }
  return hostname;
}

// src/cloudflare.js
var DEFAULT_CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
var DEFAULT_TIMEOUT_MS = 15e3;
var PROVISION_TIMEOUT_MS = 3e5;
var CLEANUP_TIMEOUT_MS = 18e4;
var INGRESS_SYNC_TIMEOUT_MS = 18e4;
var DISPLAY_NAME = "EasyDSH";
var LEGACY_DISPLAY_NAMES = Object.freeze(["DSH-Remote"]);
var SHARED_TUNNEL_NAME = "easydsh";
var LEGACY_SHARED_TUNNEL_NAMES = Object.freeze(["dsh-remote"]);
var PAGE_SIZE = 100;
var MAX_PAGES = 20;
var ACCESS_SESSION_DURATION = "720h";
function createBudget(totalMs, externalSignal) {
  const effectiveSignal = externalSignal === void 0 ? AbortSignal.timeout(totalMs) : AbortSignal.any([externalSignal, AbortSignal.timeout(totalMs)]);
  return { externalSignal, effectiveSignal };
}
var writeQueue = Promise.resolve();
function withCloudflareQueue(task) {
  const run = writeQueue.then(task, task);
  writeQueue = run.then(() => void 0, () => void 0);
  return run;
}
var PutFailure = class extends Error {
  constructor(cause) {
    super(cause instanceof Error ? cause.message : "Cloudflare ingress \u5199\u5165\u5931\u8D25");
    this.cause = cause;
  }
};
async function updateTunnelConfiguration({ api, accountId, tunnelId, buildNext, budget, onBeforeWrite }) {
  const attempt = async () => {
    const current = await api.getTunnelConfiguration(accountId, tunnelId);
    const next = buildNext(current);
    if (next === void 0) return "unchanged";
    if (budget.externalSignal?.aborted === true) {
      throw new CloudflareApiError(`Cloudflare API \u8BF7\u6C42\u5DF2\u53D6\u6D88\uFF08PUT configurations ${tunnelId}\uFF09\u3002`, { code: "aborted" });
    }
    if (typeof onBeforeWrite === "function") onBeforeWrite();
    try {
      await api.putTunnelConfiguration(accountId, tunnelId, next);
    } catch (error) {
      throw new PutFailure(error);
    }
    return "updated";
  };
  for (let attemptIndex = 0; ; attemptIndex += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof PutFailure)) throw error;
      const cause = error.cause;
      if (!(cause instanceof CloudflareApiError) || cause.code === "permission" || cause.code === "aborted") {
        throw cause;
      }
      if (cause.code === "timeout" && (budget.externalSignal?.aborted === true || budget.effectiveSignal?.aborted === true)) throw cause;
      if (attemptIndex >= 1) throw cause;
    }
  }
}
function isNotFound(error) {
  return error instanceof CloudflareApiError && error.status === 404;
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
function hasNextPage(payload, itemCount, page) {
  const total = payload?.result_info?.total_pages;
  if (typeof total === "number" && Number.isFinite(total)) {
    if (page >= total) return false;
  } else if (itemCount < PAGE_SIZE) {
    return false;
  }
  if (page >= MAX_PAGES) {
    throw new CloudflareApiError(`Cloudflare \u5206\u9875\u7ED3\u679C\u8D85\u8FC7 ${MAX_PAGES} \u9875\u4E0A\u9650\uFF0C\u65E0\u6CD5\u786E\u8BA4\u5B8C\u6574\u96C6\u5408\u3002`, { code: "pagination-truncated" });
  }
  return true;
}
var CloudflareApiError = class extends Error {
  constructor(message, { code = "cloudflare-api-error", status } = {}) {
    super(message);
    this.name = "CloudflareApiError";
    this.code = code;
    this.status = status;
  }
};
var INVISIBLE_TOKEN_CHARS = /[\p{Cf}\u034F\u180E]/gu;
var SAFE_TOKEN_CHARS = /^[A-Za-z0-9_-]+$/;
function normalizeCloudflareApiToken(raw) {
  if (typeof raw !== "string") {
    throw new CloudflareApiError("\u8BF7\u586B\u5199 Cloudflare API Token\u3002", { code: "missing-token" });
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new CloudflareApiError("\u8BF7\u586B\u5199 Cloudflare API Token\u3002", { code: "missing-token" });
  }
  const value = trimmed.replace(INVISIBLE_TOKEN_CHARS, "").trim();
  if (value === "") {
    throw new CloudflareApiError(
      "Cloudflare API Token \u4E0D\u80FD\u53EA\u5305\u542B\u4E0D\u53EF\u89C1\u5B57\u7B26\u3002\u8BF7\u4ECE Cloudflare \u63A7\u5236\u53F0\u91CD\u65B0\u590D\u5236\u5B8C\u6574 Token\u3002",
      { code: "invalid-token-format" }
    );
  }
  if (!SAFE_TOKEN_CHARS.test(value)) {
    throw new CloudflareApiError(
      "Cloudflare API Token \u683C\u5F0F\u4E0D\u6B63\u786E\uFF1A\u53EA\u80FD\u5305\u542B\u5B57\u6BCD\u3001\u6570\u5B57\u3001\u4E0B\u5212\u7EBF\u548C\u8FDE\u5B57\u7B26\uFF0C\u4E0D\u80FD\u5E26\u7A7A\u683C\u3001\u5F15\u53F7\u3001Bearer \u524D\u7F00\u6216\u5176\u4ED6\u7B26\u53F7\u3002\u8BF7\u4ECE Cloudflare \u63A7\u5236\u53F0\u91CD\u65B0\u5B8C\u6574\u590D\u5236 Token\u3002",
      { code: "invalid-token-format" }
    );
  }
  const lower = value.toLowerCase();
  if (lower.startsWith("cfat_")) {
    throw new CloudflareApiError(
      "\u68C0\u6D4B\u5230 Account API Token\uFF08cfat_\uFF09\uFF1BEasyDSH \u9700\u8981\u4F7F\u7528 User API Token\u3002\u8BF7\u5230 Cloudflare \u7684 My Profile \u2192 API Tokens \u521B\u5EFA\uFF0C\u6216\u6539\u7528 cfut_ \u5F00\u5934\u7684\u7528\u6237 Token\u3002",
      { code: "unsupported-token-type" }
    );
  }
  if (lower.startsWith("cfoat_")) {
    throw new CloudflareApiError(
      "\u68C0\u6D4B\u5230 Wrangler OAuth Token\uFF08cfoat_\uFF09\uFF0C\u5B83\u4E0D\u662F Cloudflare API Token\u3002\u8BF7\u5230 Cloudflare \u7684 My Profile \u2192 API Tokens \u521B\u5EFA User API Token\u3002",
      { code: "unsupported-token-type" }
    );
  }
  if (lower.startsWith("cfk_")) {
    throw new CloudflareApiError(
      "\u68C0\u6D4B\u5230 Global API Key\uFF08cfk_\uFF09\uFF0C\u8BF7\u4E0D\u8981\u7528\u5B83\u4EE3\u66FF API Token\u3002\u8BF7\u5230 Cloudflare \u7684 My Profile \u2192 API Tokens \u521B\u5EFA\u6240\u9700\u6743\u9650\u7684 User API Token\u3002",
      { code: "unsupported-token-type" }
    );
  }
  return value;
}
function createCloudflareClient({
  token,
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  displayName = "EasyDSH"
}) {
  const bearer = normalizeCloudflareApiToken(token);
  const base = apiBase.replace(/\/+$/, "");
  async function request(method, path, body) {
    const retryable = method === "GET" || method === "HEAD";
    const maxAttempts = retryable ? 3 : 1;
    const retryableStatus = (status) => status === 429 || status === 502 || status === 503 || status === 504;
    const abortedError = () => {
      if (signal?.aborted === true && signal.reason?.name !== "TimeoutError") {
        return new CloudflareApiError(`Cloudflare API \u8BF7\u6C42\u5DF2\u53D6\u6D88\uFF08${method} ${path}\uFF09\u3002`, { code: "aborted" });
      }
      return new CloudflareApiError(`Cloudflare API \u8BF7\u6C42\u8D85\u65F6\uFF08${method} ${path}\uFF09\u3002`, { code: "timeout" });
    };
    for (let attempt = 1; ; attempt += 1) {
      if (signal?.aborted === true) throw abortedError();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const requestSignal = signal === void 0 ? controller.signal : AbortSignal.any([controller.signal, signal]);
      let response;
      let payload;
      try {
        response = await fetchImpl(`${base}${path}`, {
          method,
          redirect: "error",
          headers: {
            authorization: `Bearer ${bearer}`,
            accept: "application/json",
            ...body === void 0 ? {} : { "content-type": "application/json" }
          },
          ...body === void 0 ? {} : { body: JSON.stringify(body) },
          signal: requestSignal
        });
        try {
          payload = await response.json();
        } catch {
          if (controller.signal.aborted || signal?.aborted === true) throw abortedError();
          payload = void 0;
        }
      } catch (error) {
        if (error instanceof CloudflareApiError) throw error;
        if (controller.signal.aborted || signal?.aborted === true) throw abortedError();
        const reason = error instanceof Error ? error.message : String(error);
        throw new CloudflareApiError(`\u65E0\u6CD5\u8FDE\u63A5 Cloudflare API\uFF1A${reason}`, { code: "network" });
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok || payload?.success !== true) {
        if (attempt < maxAttempts && retryableStatus(response.status)) {
          const rawRetryAfter = response.headers?.get?.("retry-after")?.trim() ?? "";
          const retryAfter = rawRetryAfter === "" ? Number.NaN : Number(rawRetryAfter);
          const waitMs = Number.isFinite(retryAfter) && retryAfter >= 0 ? Math.min(retryAfter * 1e3, 5e3) : 150 * 2 ** (attempt - 1);
          try {
            await waitForRetry(waitMs, signal);
          } catch {
            throw abortedError();
          }
          continue;
        }
        const details = Array.isArray(payload?.errors) ? payload.errors.map((item) => {
          if (item === null || typeof item !== "object") return "";
          const message = typeof item.message === "string" ? item.message : "";
          return message === "" ? "" : item.code === void 0 ? message : `${message}\uFF08${item.code}\uFF09`;
        }).filter(Boolean).join("\uFF1B") : "";
        const hint = response.status === 401 || response.status === 403 ? " \u8BF7\u786E\u8BA4 API Token \u5B8C\u6574\u6709\u6548\uFF0C\u4E14\u5177\u6709\u6240\u9700\u6743\u9650\u4E0E\u8D26\u6237/\u57DF\u540D\u8303\u56F4\u3002" : "";
        throw new CloudflareApiError(
          `Cloudflare API \u8BF7\u6C42\u5931\u8D25\uFF08${method} ${path}\uFF0CHTTP ${response.status}\uFF09${details === "" ? "" : `\uFF1A${details}`}${hint}`,
          { code: response.status === 401 || response.status === 403 ? "permission" : "api-error", status: response.status }
        );
      }
      return payload;
    }
  }
  async function verifyToken() {
    const payload = await request("GET", "/user/tokens/verify");
    if (payload.result?.status !== "active") {
      throw new CloudflareApiError("Cloudflare API Token \u672A\u5904\u4E8E active \u72B6\u6001\u3002", { code: "token-inactive" });
    }
    return payload.result;
  }
  async function currentUserEmail() {
    const payload = await request("GET", "/user");
    const email = typeof payload.result?.email === "string" ? payload.result.email.trim() : "";
    if (email === "" || !email.includes("@")) {
      throw new CloudflareApiError(
        "\u65E0\u6CD5\u8BFB\u53D6\u5F53\u524D\u8D26\u53F7\u90AE\u7BB1\uFF08\u9700\u8981 User Details Read \u6743\u9650\uFF09\u3002\u8BF7\u7ED9 Cloudflare API Token \u589E\u52A0\u8BE5\u6743\u9650\u540E\u91CD\u8BD5\u3002",
        { code: "email-unavailable" }
      );
    }
    return email;
  }
  async function resolveZone(hostname) {
    const labels = hostname.split(".");
    for (let index = 0; index < labels.length - 1; index += 1) {
      const candidate = labels.slice(index).join(".");
      const zones = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const payload = await request("GET", `/zones?name=${encodeURIComponent(candidate)}&per_page=${PAGE_SIZE}&page=${page}`);
        const items = Array.isArray(payload.result) ? payload.result : [];
        zones.push(...items);
        if (!hasNextPage(payload, items.length, page)) break;
      }
      const matches = zones.filter((item) => typeof item?.name === "string" && item.name.toLowerCase().replace(/\.$/, "") === candidate);
      if (matches.length === 0) continue;
      const active = matches.filter((item) => item.status === void 0 || item.status === "active");
      if (active.length === 0) {
        throw new CloudflareApiError(
          `\u57DF\u540D ${matches[0].name ?? candidate} \u5C1A\u672A\u5728 Cloudflare \u6FC0\u6D3B\uFF08\u5F53\u524D\u72B6\u6001\uFF1A${matches[0].status}\uFF09\u3002\u8BF7\u5148\u6309\u300A\u524D\u7F6E\u51C6\u5907\u624B\u518C\u300B\u5B8C\u6210 DNS \u63A5\u5165\u5E76\u7B49\u5F85 Active\u3002`,
          { code: "zone-inactive" }
        );
      }
      const unique = [...new Map(active.map((item) => [item.id, item])).values()];
      if (unique.length > 1) {
        throw new CloudflareApiError(
          `\u57DF\u540D ${candidate} \u5339\u914D\u5230\u591A\u4E2A Cloudflare Zone\uFF08${unique.map((item) => `${item.name ?? item.id}@${item.account?.id ?? "?"}`).join("\u3001")}\uFF09\u3002\u8BF7\u4F7F\u7528\u53EA\u5305\u542B\u76EE\u6807\u8D26\u53F7\u7684 API Token\u3002`,
          { code: "zone-ambiguous" }
        );
      }
      const zone = unique[0];
      if (typeof zone.id !== "string" || typeof zone.account?.id !== "string") {
        throw new CloudflareApiError("Cloudflare Zone \u54CD\u5E94\u7F3A\u5C11 zone.id \u6216 zone.account.id\u3002", { code: "invalid-response" });
      }
      return { zoneId: zone.id, zoneName: zone.name ?? candidate, accountId: zone.account.id };
    }
    throw new CloudflareApiError(
      `\u6CA1\u6709\u627E\u5230 ${hostname} \u6240\u5728\u7684 Cloudflare Zone\u3002\u8BF7\u786E\u8BA4\u57DF\u540D\u5DF2\u6258\u7BA1\u5728 Cloudflare\uFF0C\u4E14 Token \u5177\u6709 Zone Read \u6743\u9650\u3002`,
      { code: "zone-not-found" }
    );
  }
  async function listZones() {
    const zones = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request("GET", `/zones?status=active&per_page=${PAGE_SIZE}&page=${page}`);
      const items = Array.isArray(payload.result) ? payload.result : [];
      for (const zone of items) {
        if (typeof zone?.name === "string" && zone.name !== "") zones.push(zone);
      }
      if (!hasNextPage(payload, items.length, page)) break;
    }
    return zones;
  }
  async function getOrganization(accountId) {
    const payload = await request("GET", `/accounts/${encodeURIComponent(accountId)}/access/organizations`);
    const authDomain = typeof payload.result?.auth_domain === "string" ? payload.result.auth_domain.trim() : "";
    if (authDomain === "") {
      throw new CloudflareApiError(
        "Cloudflare \u8D26\u53F7\u8FD8\u6CA1\u6709\u8FD4\u56DE\u56E2\u961F\u57DF auth_domain\u3002\u8BF7\u5148\u5728 Zero Trust \u4E2D\u5B8C\u6210\u521D\u59CB\u5316\uFF0C\u5E76\u786E\u8BA4 Token \u5177\u6709 Access: Organizations, Identity Providers, and Groups Read \u6743\u9650\u3002",
        { code: "team-domain-unavailable" }
      );
    }
    return normalizeIssuer(authDomain);
  }
  async function findAccessApplication(accountId, hostname) {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/access/apps?domain=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}&page=${page}`
      );
      const apps = Array.isArray(payload.result) ? payload.result : [];
      const found = apps.find((app) => coversHostname(app, hostname));
      if (found !== void 0) {
        if (found.type !== "self_hosted") {
          throw new CloudflareApiError(
            `\u5DF2\u627E\u5230 Access \u5E94\u7528 ${hostname}\uFF0C\u4F46\u5176\u7C7B\u578B\u4E3A ${String(found.type ?? "\u672A\u77E5")}\uFF0C\u4E0D\u662F self_hosted\u3002\u8BF7\u5728 Cloudflare \u63A7\u5236\u53F0\u79FB\u9664\u6216\u6539\u540D\u8BE5\u5E94\u7528\u540E\u91CD\u8BD5\u3002`,
            { code: "access-app-type-mismatch" }
          );
        }
        return found;
      }
      if (!hasNextPage(payload, apps.length, page)) return void 0;
    }
    return void 0;
  }
  async function listAccessApplications(accountId, hostname) {
    const found = [];
    const seen = /* @__PURE__ */ new Set();
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/access/apps?domain=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}&page=${page}`
      );
      const apps = Array.isArray(payload.result) ? payload.result : [];
      for (const app of apps) {
        if (!targetsHostname(app, hostname)) continue;
        const key = typeof app?.id === "string" ? `id:${app.id}` : void 0;
        if (key !== void 0) {
          if (seen.has(key)) continue;
          seen.add(key);
        }
        found.push(app);
      }
      if (!hasNextPage(payload, apps.length, page)) break;
    }
    return found;
  }
  async function createAccessApplication(accountId, hostname, include) {
    const payload = await request("POST", `/accounts/${encodeURIComponent(accountId)}/access/apps`, {
      name: `${displayName} ${hostname}`,
      domain: hostname,
      type: "self_hosted",
      session_duration: ACCESS_SESSION_DURATION,
      app_launcher_visible: false,
      http_only_cookie_attribute: true,
      policies: [{
        name: `${displayName} allow`,
        decision: "allow",
        precedence: 1,
        include
      }]
    });
    const app = payload.result;
    if (typeof app?.aud !== "string" || app.aud === "") {
      throw new CloudflareApiError("Cloudflare \u521B\u5EFA Access \u5E94\u7528\u540E\u6CA1\u6709\u8FD4\u56DE AUD\u3002", { code: "invalid-response" });
    }
    return app;
  }
  async function deleteAccessApplication(accountId, appId) {
    return request("DELETE", `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}`);
  }
  async function listAccessPolicies(accountId, appId) {
    const policies = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}/policies?per_page=${PAGE_SIZE}&page=${page}`
      );
      const items = Array.isArray(payload.result) ? payload.result : [];
      policies.push(...items);
      if (!hasNextPage(payload, items.length, page)) break;
    }
    return policies;
  }
  async function updateAccessPolicy(accountId, appId, policyId, body) {
    const payload = await request(
      "PUT",
      `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}/policies/${encodeURIComponent(policyId)}`,
      body
    );
    return payload.result;
  }
  async function findTunnel(accountId, tunnelName) {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?name=${encodeURIComponent(tunnelName)}&is_deleted=false&per_page=${PAGE_SIZE}&page=${page}`
      );
      const tunnels = Array.isArray(payload.result) ? payload.result : [];
      const found = tunnels.find((tunnel) => tunnel?.name === tunnelName);
      if (found !== void 0) {
        if (found.config_src !== "cloudflare") {
          throw new CloudflareApiError(
            `\u5DF2\u627E\u5230 Tunnel ${tunnelName}\uFF0C\u4F46\u5B83\u7531\u672C\u5730\u914D\u7F6E\u6587\u4EF6\u7BA1\u7406\uFF08config_src=${String(found.config_src ?? "\u672A\u77E5")}\uFF09\uFF0C\u65E0\u6CD5\u901A\u8FC7 API \u5199\u5165 ingress\u3002\u8BF7\u6539\u7528\u5176\u4ED6\u4E3B\u673A\u540D\u6216\u5148\u5728 Cloudflare \u8F6C\u6362\u8BE5 Tunnel\u3002`,
            { code: "tunnel-config-source-mismatch" }
          );
        }
        if (typeof found.id !== "string" || found.id.trim() === "") {
          throw new CloudflareApiError("Cloudflare \u8FD4\u56DE\u4E86\u7F3A\u5931\u6216\u65E0\u6548\u7684 Tunnel ID\u3002", { code: "invalid-response" });
        }
        return found;
      }
      if (!hasNextPage(payload, tunnels.length, page)) return void 0;
    }
    return void 0;
  }
  async function createTunnel(accountId, tunnelName) {
    const payload = await request("POST", `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`, {
      name: tunnelName,
      config_src: "cloudflare"
    });
    const tunnel = payload.result;
    if (typeof tunnel?.id !== "string" || tunnel.id === "") {
      throw new CloudflareApiError("Cloudflare \u521B\u5EFA Tunnel \u540E\u6CA1\u6709\u8FD4\u56DE id\u3002", { code: "invalid-response" });
    }
    return tunnel;
  }
  async function getTunnelToken(accountId, tunnelId) {
    const payload = await request(
      "GET",
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`
    );
    const value = typeof payload.result === "string" ? payload.result.trim() : "";
    if (value === "") {
      throw new CloudflareApiError("Cloudflare \u6CA1\u6709\u8FD4\u56DE Tunnel Token\u3002", { code: "invalid-response" });
    }
    return value;
  }
  async function getTunnelConfiguration(accountId, tunnelId) {
    const payload = await request(
      "GET",
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`
    );
    const config = payload.result?.config;
    return config !== null && typeof config === "object" && !Array.isArray(config) ? config : void 0;
  }
  async function putTunnelConfiguration(accountId, tunnelId, config) {
    return request(
      "PUT",
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
      { config }
    );
  }
  async function listDnsRecords(zoneId, hostname) {
    const records = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}&page=${page}`
      );
      const items = Array.isArray(payload.result) ? payload.result : [];
      records.push(...items);
      if (!hasNextPage(payload, items.length, page)) break;
    }
    return records;
  }
  async function createDnsRecord(zoneId, hostname, target) {
    const payload = await request("POST", `/zones/${encodeURIComponent(zoneId)}/dns_records`, {
      type: "CNAME",
      name: hostname,
      content: target,
      proxied: true,
      ttl: 1
    });
    return payload.result;
  }
  async function patchDnsRecord(zoneId, recordId, patch) {
    const payload = await request(
      "PATCH",
      `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
      patch
    );
    return payload.result;
  }
  async function deleteDnsRecord(zoneId, recordId) {
    return request(
      "DELETE",
      `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`
    );
  }
  return {
    request,
    verifyToken,
    currentUserEmail,
    resolveZone,
    listZones,
    getOrganization,
    findAccessApplication,
    listAccessApplications,
    createAccessApplication,
    deleteAccessApplication,
    listAccessPolicies,
    updateAccessPolicy,
    findTunnel,
    createTunnel,
    getTunnelToken,
    getTunnelConfiguration,
    putTunnelConfiguration,
    listDnsRecords,
    createDnsRecord,
    patchDnsRecord,
    deleteDnsRecord
  };
}
function waitForRetry(ms, signal) {
  if (signal === void 0) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
function normalizeHostnameCandidate(value) {
  const trimmed = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (trimmed === "" || trimmed.includes("\\")) return "";
  if (trimmed.includes("://")) {
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      if (url.port !== "" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") return "";
      const alternate = new URL(trimmed.replace(/^[a-z][a-z0-9+.-]*:/i, url.protocol === "https:" ? "http:" : "https:"));
      if (alternate.port !== "") return "";
      if (url.pathname !== "/" && url.pathname !== "") return "";
      return url.hostname.toLowerCase().replace(/\.$/, "");
    } catch {
      return "";
    }
  }
  if (/[:?#]/.test(trimmed)) return "";
  return trimmed.replace(/\/+$/, "").replace(/\.$/, "");
}
function coversHostname(app, hostname) {
  const candidates = [];
  if (typeof app?.domain === "string") candidates.push(app.domain);
  if (Array.isArray(app?.destinations)) {
    for (const destination of app.destinations) {
      if (destination?.type === "public" && typeof destination.uri === "string") candidates.push(destination.uri);
    }
  }
  return candidates.some((value) => normalizeHostnameCandidate(value) === hostname);
}
function targetsHostname(app, hostname) {
  if (coversHostname(app, hostname)) return true;
  if (Array.isArray(app?.destinations)) {
    for (const destination of app.destinations) {
      if (destination?.type !== "public" || typeof destination.uri !== "string") continue;
      const parsed = parsePublicDestination(destination.uri);
      if (parsed !== void 0 && parsed.hostname === hostname) return true;
    }
  }
  if (typeof app?.domain === "string") {
    const parsed = parsePublicDestination(app.domain);
    if (parsed !== void 0 && parsed.hostname === hostname) return true;
  }
  return false;
}
function parsePublicDestination(uri) {
  if (typeof uri !== "string") return void 0;
  const trimmed = uri.trim().toLowerCase();
  if (trimmed === "" || trimmed.includes("\\")) return void 0;
  if (trimmed.includes("://")) {
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "http:" && url.protocol !== "https:") return void 0;
      if (url.port !== "" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") return void 0;
      const alternate = new URL(trimmed.replace(/^[a-z][a-z0-9+.-]*:/i, url.protocol === "https:" ? "http:" : "https:"));
      if (alternate.port !== "") return void 0;
      const hostname2 = url.hostname.toLowerCase().replace(/\.$/, "");
      if (hostname2 === "") return void 0;
      return { hostname: hostname2, path: url.pathname };
    } catch {
      return void 0;
    }
  }
  if (/[:?#]/.test(trimmed)) return void 0;
  const slash = trimmed.indexOf("/");
  const rawHostname = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const path = slash === -1 ? "/" : `/${trimmed.slice(slash + 1)}`;
  if (rawHostname === "" || /\s/.test(rawHostname) || rawHostname.includes("@")) return void 0;
  if (rawHostname.startsWith(".") || rawHostname.includes("..") || /[^a-z0-9.-]/.test(rawHostname)) return void 0;
  const hostname = rawHostname.replace(/\.+$/, "");
  if (hostname === "") return void 0;
  return { hostname, path };
}
function checkSingleHostDestination(app, hostname) {
  const rawDomain = app?.domain;
  let domainHost;
  if (rawDomain !== void 0 && rawDomain !== null) {
    if (typeof rawDomain !== "string") return "ambiguous-destinations";
    domainHost = normalizeHostnameCandidate(rawDomain);
    if (domainHost === "") return "ambiguous-destinations";
  }
  if (app?.destinations !== void 0 && app?.destinations !== null) {
    if (!Array.isArray(app.destinations)) return "ambiguous-destinations";
    if (app.destinations.length > 1) return "multi-destination";
    if (app.destinations.length === 1) {
      const destination = app.destinations[0];
      if (destination === null || typeof destination !== "object" || Array.isArray(destination)) return "ambiguous-destinations";
      if (destination.type !== "public") return "ambiguous-destinations";
      const parsed = parsePublicDestination(destination.uri);
      if (parsed === void 0) return "ambiguous-destinations";
      if (domainHost !== void 0 && domainHost !== parsed.hostname) return "ambiguous-destinations";
      if (parsed.hostname !== hostname) return "multi-destination";
      if (parsed.path !== "" && parsed.path !== "/") return "multi-destination";
      return "ok";
    }
  }
  if (domainHost === void 0) return "ambiguous-destinations";
  if (domainHost !== hostname) return "multi-destination";
  return "ok";
}
function managedDisplayNames(displayName) {
  return [.../* @__PURE__ */ new Set([displayName, ...LEGACY_DISPLAY_NAMES])];
}
function isManagedAccessAppSignature(app, hostname, displayName) {
  return app?.type === "self_hosted" && typeof app?.name === "string" && managedDisplayNames(displayName).some((name) => app.name === `${name} ${hostname}`) && checkSingleHostDestination(app, hostname) === "ok";
}
function accessIncludeRules(identities) {
  const rules = [];
  for (const raw of identities ?? []) {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (value === "") continue;
    if (/^sub:/i.test(value)) {
      throw new CloudflareApiError(
        "\u81EA\u52A8\u521B\u5EFA\u7684 Access \u7B56\u7565\u4EC5\u652F\u6301\u5B8C\u6574\u90AE\u7BB1\u548C @\u57DF\u540D\uFF0C\u5F53\u524D\u914D\u7F6E\u5305\u542B sub: \u9879\u3002",
        { code: "unsupported-identity" }
      );
    }
    if (value.startsWith("@")) rules.push({ email_domain: { domain: value.slice(1) } });
    else rules.push({ email: { email: value } });
  }
  return rules;
}
function accessRuleKey(rule) {
  if (rule?.email && typeof rule.email.email === "string") {
    return `email:${rule.email.email.trim().toLowerCase()}`;
  }
  if (rule?.email_domain && typeof rule.email_domain.domain === "string") {
    return `email_domain:${rule.email_domain.domain.trim().toLowerCase()}`;
  }
  return void 0;
}
function accessRulesEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  const leftKeys = left.map(accessRuleKey);
  const rightKeys = right.map(accessRuleKey);
  if (leftKeys.some((key) => key === void 0) || rightKeys.some((key) => key === void 0)) return false;
  const uniqueLeft = new Set(leftKeys);
  const uniqueRight = new Set(rightKeys);
  if (uniqueLeft.size !== uniqueRight.size) return false;
  for (const key of uniqueLeft) if (!uniqueRight.has(key)) return false;
  return true;
}
function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function isRecognizableAccessRule(rule) {
  if (!isPlainObject(rule)) return false;
  const keys = Object.keys(rule);
  if (keys.length !== 1) return false;
  if (keys[0] === "email") {
    return isPlainObject(rule.email) && Object.keys(rule.email).length === 1 && typeof rule.email.email === "string" && rule.email.email.trim() !== "";
  }
  if (keys[0] === "email_domain") {
    return isPlainObject(rule.email_domain) && Object.keys(rule.email_domain).length === 1 && typeof rule.email_domain.domain === "string" && rule.email_domain.domain.trim() !== "";
  }
  return false;
}
var MANAGED_ACCESS_POLICY_KEYS = /* @__PURE__ */ new Set([
  "id",
  "name",
  "decision",
  "precedence",
  "include",
  "exclude",
  "require",
  "reusable",
  "created_at",
  "updated_at"
]);
function isEmptyOrAbsentList(value) {
  return value === void 0 || value === null || Array.isArray(value) && value.length === 0;
}
function isManagedAccessPolicy(policy, displayName) {
  if (!isPlainObject(policy)) return false;
  for (const key of Reflect.ownKeys(policy)) {
    if (typeof key !== "string" || !MANAGED_ACCESS_POLICY_KEYS.has(key)) return false;
  }
  if (policy.decision !== "allow") return false;
  if (policy.reusable !== void 0 && policy.reusable !== false) return false;
  if (!managedDisplayNames(displayName).some((name) => policy.name === `${name} allow`)) return false;
  if (!isEmptyOrAbsentList(policy.require) || !isEmptyOrAbsentList(policy.exclude)) return false;
  if (!Array.isArray(policy.include) || policy.include.length === 0) return false;
  return policy.include.every(isRecognizableAccessRule);
}
function tunnelNameFor() {
  return SHARED_TUNNEL_NAME;
}
async function resolveSharedTunnel(api, accountId) {
  const names = [SHARED_TUNNEL_NAME, ...LEGACY_SHARED_TUNNEL_NAMES];
  const settled = await Promise.allSettled(names.map((name) => api.findTunnel(accountId, name)));
  const rejected = settled.filter((entry) => entry.status === "rejected");
  const aborted = rejected.find((entry) => entry.reason instanceof CloudflareApiError && entry.reason.code === "aborted");
  if (aborted !== void 0) throw aborted.reason;
  if (rejected.length > 0) throw rejected[0].reason;
  const found = names.map((name, index) => ({ name, tunnel: settled[index].value })).filter((entry) => entry.tunnel !== void 0);
  if (found.length > 1) {
    throw new CloudflareApiError(
      `\u68C0\u6D4B\u5230\u591A\u4E2A EasyDSH \u5171\u4EAB Tunnel\uFF08${found.map((entry) => entry.name).join("\u3001")}\uFF09\u3002\u4E3A\u907F\u514D\u5199\u9519 Tunnel \u6216\u6F0F\u6E05\u7406\uFF0C\u672C\u6B21\u672A\u4FEE\u6539\u4EFB\u4F55 Cloudflare \u8D44\u6E90\uFF1B\u8BF7\u5728 Cloudflare \u63A7\u5236\u53F0\u786E\u8BA4\u5E76\u53EA\u4FDD\u7559\u4E00\u4E2A\u5171\u4EAB Tunnel \u540E\u91CD\u8BD5\u3002`,
      { code: "shared-tunnel-ambiguous" }
    );
  }
  return found[0];
}
function withPublishedApplication(current, hostname, service) {
  const config = current !== null && typeof current === "object" && !Array.isArray(current) ? current : {};
  const ingress = Array.isArray(config.ingress) ? config.ingress : [];
  const target = hostname.trim().toLowerCase().replace(/\.$/, "");
  const ruleHostname = (rule2) => typeof rule2?.hostname === "string" ? rule2.hostname.trim().toLowerCase().replace(/\.$/, "") : "";
  const hasPath = (rule2) => typeof rule2?.path === "string" && rule2.path !== "";
  const isTargetRule = (rule2) => ruleHostname(rule2) === target && !hasPath(rule2);
  const isCatchAll = (rule2) => (rule2?.hostname === void 0 || rule2?.hostname === null || rule2?.hostname === "") && !hasPath(rule2);
  const previous = ingress.find(isTargetRule);
  const rest = ingress.filter((rule2) => !isTargetRule(rule2) && !isCatchAll(rule2));
  const catchAlls = ingress.filter(isCatchAll);
  const catchAll = catchAlls.length > 0 ? catchAlls[catchAlls.length - 1] : { service: "http_status:404" };
  const rule = {
    ...previous !== null && typeof previous === "object" ? previous : {},
    hostname: target,
    service,
    originRequest: previous?.originRequest !== null && typeof previous?.originRequest === "object" && !Array.isArray(previous?.originRequest) ? previous.originRequest : {}
  };
  const wildcardIndex = rest.findIndex((item) => typeof item?.hostname === "string" && item.hostname.includes("*"));
  const ordered = wildcardIndex === -1 ? [...rest, rule] : [...rest.slice(0, wildcardIndex), rule, ...rest.slice(wildcardIndex)];
  return { ...config, ingress: [...ordered, catchAll] };
}
function removePublishedApplication(current, hostname) {
  const config = current !== null && typeof current === "object" && !Array.isArray(current) ? current : {};
  const ingress = Array.isArray(config.ingress) ? config.ingress : [];
  const target = hostname.trim().toLowerCase().replace(/\.$/, "");
  const ruleHostname = (rule) => typeof rule?.hostname === "string" ? rule.hostname.trim().toLowerCase().replace(/\.$/, "") : "";
  const hasPath = (rule) => typeof rule?.path === "string" && rule.path !== "";
  const isTargetRule = (rule) => ruleHostname(rule) === target && !hasPath(rule);
  const isCatchAll = (rule) => (rule?.hostname === void 0 || rule?.hostname === null || rule?.hostname === "") && !hasPath(rule);
  const rest = ingress.filter((rule) => !isTargetRule(rule) && !isCatchAll(rule));
  const catchAlls = ingress.filter(isCatchAll);
  const catchAll = catchAlls.length > 0 ? catchAlls[catchAlls.length - 1] : { service: "http_status:404" };
  return { ...config, ingress: [...rest, catchAll] };
}
async function syncCloudflareIngress({
  token,
  hostname,
  service,
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal
}) {
  const host = normalizePublicHostname(hostname);
  if (typeof service !== "string" || service.trim() === "") {
    throw new CloudflareApiError("\u65E0\u6CD5\u8BFB\u53D6 EasyDSH \u7684\u76D1\u542C\u5730\u5740\u3002", { code: "service-unavailable" });
  }
  const normalizedToken = normalizeCloudflareApiToken(token);
  const budget = createBudget(INGRESS_SYNC_TIMEOUT_MS, signal);
  const api = createCloudflareClient({ token: normalizedToken, fetchImpl, apiBase, timeoutMs, signal: budget.effectiveSignal });
  return withCloudflareQueue(async () => {
    const zone = await api.resolveZone(host);
    const shared = await resolveSharedTunnel(api, zone.accountId);
    const tunnel = shared?.tunnel;
    if (tunnel === void 0) return "missing";
    return updateTunnelConfiguration({
      api,
      accountId: zone.accountId,
      tunnelId: tunnel.id,
      budget,
      buildNext: (current) => {
        const ingress = Array.isArray(current?.ingress) ? current.ingress : [];
        const published = ingress.find((rule) => typeof rule?.hostname === "string" && rule.hostname.trim().toLowerCase().replace(/\.$/, "") === host && !(typeof rule?.path === "string" && rule.path !== ""));
        if (published?.service === service) return void 0;
        return withPublishedApplication(current, host, service);
      }
    });
  });
}
async function provisionCloudflare({
  token,
  hostname,
  service,
  identities = [],
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  displayName = "EasyDSH",
  managedAccessAppId = "",
  signal
}) {
  const host = normalizePublicHostname(hostname);
  if (typeof service !== "string" || service.trim() === "") {
    throw new CloudflareApiError("\u65E0\u6CD5\u8BFB\u53D6 EasyDSH \u7684\u76D1\u542C\u5730\u5740\u3002", { code: "service-unavailable" });
  }
  const normalizedToken = normalizeCloudflareApiToken(token);
  const recordedAccessAppId = typeof managedAccessAppId === "string" ? managedAccessAppId.trim() : "";
  const initialRules = accessIncludeRules(identities);
  const budget = createBudget(PROVISION_TIMEOUT_MS, signal);
  const api = createCloudflareClient({ token: normalizedToken, fetchImpl, apiBase, timeoutMs, displayName, signal: budget.effectiveSignal });
  return withCloudflareQueue(async () => {
    await api.verifyToken();
    const zone = await api.resolveZone(host);
    const teamDomain = await api.getOrganization(zone.accountId);
    const accessCandidates = await api.listAccessApplications(zone.accountId, host);
    if (accessCandidates.length > 1) {
      throw new CloudflareApiError(
        `\u68C0\u6D4B\u5230\u591A\u4E2A Access \u5E94\u7528\u540C\u65F6\u6307\u5411\u4E3B\u673A\u540D ${host}\uFF08${accessCandidates.map((candidate) => String(candidate?.name ?? candidate?.id ?? "\u672A\u77E5")).join("\u3001")}\uFF09\u3002\u8BF7\u5148\u5728 Cloudflare \u63A7\u5236\u53F0\u786E\u8BA4\u5E76\u79FB\u9664\u591A\u4F59\u5E94\u7528\u540E\u91CD\u8BD5\uFF1B\u672C\u6B21\u672A\u4FEE\u6539\u4EFB\u4F55 Cloudflare \u8D44\u6E90\u3002`,
        { code: "access-policy-mismatch" }
      );
    }
    const existingApp = accessCandidates[0];
    if (existingApp !== void 0 && existingApp.type !== "self_hosted") {
      throw new CloudflareApiError(
        `\u5DF2\u627E\u5230 Access \u5E94\u7528 ${host}\uFF0C\u4F46\u5176\u7C7B\u578B\u4E3A ${String(existingApp.type ?? "\u672A\u77E5")}\uFF0C\u4E0D\u662F self_hosted\u3002\u8BF7\u5728 Cloudflare \u63A7\u5236\u53F0\u79FB\u9664\u6216\u6539\u540D\u8BE5\u5E94\u7528\u540E\u91CD\u8BD5\u3002`,
        { code: "access-app-type-mismatch" }
      );
    }
    const sharedTunnel = await resolveSharedTunnel(api, zone.accountId);
    const existingTunnel = sharedTunnel?.tunnel;
    const tunnelName = sharedTunnel?.name ?? tunnelNameFor();
    const existingTarget = existingTunnel === void 0 ? null : `${existingTunnel.id}.cfargotunnel.com`.toLowerCase();
    const recordsBefore = sameNameRecords(await api.listDnsRecords(zone.zoneId, host), host);
    assertDnsAvailable(host, recordsBefore, existingTarget);
    let ownerEmail = "";
    let app = existingApp;
    let rules = initialRules;
    if (rules.length === 0) {
      ownerEmail = await api.currentUserEmail();
      rules = [{ email: { email: ownerEmail } }];
    }
    let accessPoliciesUnchanged = false;
    let accessPoliciesUpdated = false;
    let accessAppManaged = false;
    if (app === void 0) {
      app = await api.createAccessApplication(zone.accountId, host, rules);
      accessAppManaged = true;
    } else {
      if (typeof app.id !== "string" || app.id === "") {
        throw new CloudflareApiError(`\u5DF2\u627E\u5230 Access \u5E94\u7528 ${host}\uFF0C\u4F46 Cloudflare \u6CA1\u6709\u8FD4\u56DE\u5E94\u7528 ID\u3002`, { code: "invalid-response" });
      }
      const destinationCheck = checkSingleHostDestination(app, host);
      const policies = await api.listAccessPolicies(zone.accountId, app.id);
      accessAppManaged = destinationCheck === "ok" && (recordedAccessAppId !== "" ? app.id === recordedAccessAppId : isManagedAccessAppSignature(app, host, displayName) && policies.length === 1 && isManagedAccessPolicy(policies[0], displayName));
      if (policies.length === 1 && policies[0]?.decision === "allow" && isEmptyOrAbsentList(policies[0]?.exclude) && isEmptyOrAbsentList(policies[0]?.require) && accessRulesEqual(policies[0]?.include, rules)) {
        accessPoliciesUnchanged = true;
      } else if (destinationCheck === "ok" && policies.length === 1 && isManagedAccessPolicy(policies[0], displayName)) {
        await api.updateAccessPolicy(zone.accountId, app.id, policies[0].id, {
          name: policies[0].name,
          decision: "allow",
          include: rules,
          ...Number.isInteger(policies[0].precedence) ? { precedence: policies[0].precedence } : {}
        });
        accessPoliciesUpdated = true;
      } else {
        throw new CloudflareApiError(
          `\u5DF2\u627E\u5230 Access \u5E94\u7528 ${host}\uFF0C\u4F46\u5176\u8BBF\u95EE\u7B56\u7565\u4E0E\u5F53\u524D allowedIdentities \u4E0D\u4E00\u81F4\uFF0C\u6216\u4E0D\u662F EasyDSH \u7BA1\u7406\u7684\u7B80\u6613\u5355\u4E3B\u673A Allow \u7B56\u7565${destinationCheck === "ok" ? "" : `\uFF08destination \u6821\u9A8C\uFF1A${destinationCheck}\uFF09`}\u3002\u8BF7\u5728 Cloudflare \u63A7\u5236\u53F0\u5BF9\u9F50\u7B56\u7565\uFF0C\u6216\u6E05\u7A7A\u672C\u5730 allowedIdentities \u540E\u91CD\u8BD5\uFF1B\u672C\u6B21\u672A\u4FEE\u6539 Tunnel/DNS\u3002`,
          { code: "access-policy-mismatch" }
        );
      }
    }
    if (typeof app.aud !== "string" || app.aud === "") {
      throw new CloudflareApiError(`\u5DF2\u627E\u5230 Access \u5E94\u7528 ${host}\uFF0C\u4F46 Cloudflare \u6CA1\u6709\u8FD4\u56DE AUD\u3002`, { code: "invalid-response" });
    }
    let tunnel = existingTunnel;
    if (tunnel === void 0) {
      tunnel = await api.createTunnel(zone.accountId, tunnelName);
    }
    const tunnelToken = await api.getTunnelToken(zone.accountId, tunnel.id);
    const target = `${tunnel.id}.cfargotunnel.com`;
    await updateTunnelConfiguration({
      api,
      accountId: zone.accountId,
      tunnelId: tunnel.id,
      budget,
      buildNext: (currentConfig) => withPublishedApplication(currentConfig, host, service)
    });
    const records = sameNameRecords(await api.listDnsRecords(zone.zoneId, host), host);
    assertDnsAvailable(host, records, target.toLowerCase());
    let createdDns = false;
    let updatedDns = false;
    if (records.length === 1) {
      const record = records[0];
      if (record.proxied !== true) {
        await api.patchDnsRecord(zone.zoneId, record.id, { proxied: true });
        updatedDns = true;
      }
    } else {
      await api.createDnsRecord(zone.zoneId, host, target);
      createdDns = true;
    }
    return {
      publicHostname: host,
      teamDomain,
      audience: app.aud,
      accessAppManaged,
      tunnelToken,
      tunnelId: tunnel.id,
      tunnelName,
      accessAppId: app.id,
      dnsTarget: target,
      accessAppCreated: existingApp === void 0,
      accessAppReused: existingApp !== void 0,
      accessPoliciesUnchanged,
      accessPoliciesUpdated,
      tunnelCreated: existingTunnel === void 0,
      dnsRecordCreated: createdDns,
      dnsRecordUpdated: updatedDns,
      ownerEmail: ownerEmail === "" ? void 0 : ownerEmail
    };
  });
}
async function cleanupCloudflare({
  token,
  hostname,
  managedAccessAppId = "",
  displayName = "EasyDSH",
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal
}) {
  const host = normalizePublicHostname(hostname);
  const normalizedToken = normalizeCloudflareApiToken(token);
  const recordedAccessAppId = typeof managedAccessAppId === "string" ? managedAccessAppId.trim() : "";
  const budget = createBudget(CLEANUP_TIMEOUT_MS, signal);
  const api = createCloudflareClient({ token: normalizedToken, fetchImpl, apiBase, timeoutMs, signal: budget.effectiveSignal });
  return withCloudflareQueue(async () => {
    const result = {
      accessAppDeleted: false,
      dnsRecordsDeleted: 0,
      ingressRemoved: false,
      tunnelKept: true,
      errors: [],
      cloudMutationStarted: false
    };
    const rethrowEarlyAbort = (error) => {
      if (error instanceof CloudflareApiError && error.code === "aborted" && !result.cloudMutationStarted) throw error;
    };
    const throwIfPreMutationAborted = () => {
      if (!result.cloudMutationStarted && budget.externalSignal?.aborted === true) {
        throw new CloudflareApiError(`Cloudflare API \u8BF7\u6C42\u5DF2\u53D6\u6D88\uFF08\u6E05\u7406 ${host}\uFF09\u3002`, { code: "aborted" });
      }
    };
    let zone;
    try {
      zone = await api.resolveZone(host);
    } catch (error) {
      if (error instanceof CloudflareApiError && error.code === "aborted") throw error;
      result.errors.push(`\u89E3\u6790 Zone \u5931\u8D25\uFF1A${errorText(error)}`);
      throwIfPreMutationAborted();
      return result;
    }
    let tunnel;
    try {
      tunnel = (await resolveSharedTunnel(api, zone.accountId))?.tunnel;
    } catch (error) {
      if (error instanceof CloudflareApiError && error.code === "aborted") throw error;
      result.errors.push(`\u67E5\u627E\u5171\u4EAB Tunnel \u5931\u8D25\uFF1A${errorText(error)}`);
      throwIfPreMutationAborted();
      return result;
    }
    if (tunnel !== void 0) {
      try {
        const status = await updateTunnelConfiguration({
          api,
          accountId: zone.accountId,
          tunnelId: tunnel.id,
          budget,
          buildNext: (current) => {
            const ingress = Array.isArray(current?.ingress) ? current.ingress : [];
            const hasTarget = ingress.some((rule) => typeof rule?.hostname === "string" && rule.hostname.trim().toLowerCase().replace(/\.$/, "") === host && !(typeof rule?.path === "string" && rule.path !== ""));
            if (!hasTarget) return void 0;
            return removePublishedApplication(current, host);
          },
          onBeforeWrite: () => {
            result.cloudMutationStarted = true;
          }
        });
        result.ingressRemoved = status === "updated";
      } catch (error) {
        rethrowEarlyAbort(error);
        result.errors.push(`\u79FB\u9664 ingress \u89C4\u5219\u5931\u8D25\uFF1A${errorText(error)}`);
      }
      try {
        const target = `${tunnel.id}.cfargotunnel.com`.toLowerCase();
        const records = sameNameRecords(await api.listDnsRecords(zone.zoneId, host), host);
        const matching = records.filter((record) => record?.type === "CNAME" && typeof record?.content === "string" && record.content.toLowerCase().replace(/\.$/, "") === target);
        for (const record of matching) {
          try {
            result.cloudMutationStarted = true;
            await api.deleteDnsRecord(zone.zoneId, record.id);
            result.dnsRecordsDeleted += 1;
          } catch (error) {
            if (isNotFound(error)) result.dnsRecordsDeleted += 1;
            else {
              rethrowEarlyAbort(error);
              result.errors.push(`\u5220\u9664 DNS \u8BB0\u5F55 ${record.name ?? host} \u5931\u8D25\uFF1A${errorText(error)}`);
            }
          }
        }
      } catch (error) {
        rethrowEarlyAbort(error);
        result.errors.push(`\u8BFB\u53D6 DNS \u8BB0\u5F55\u5931\u8D25\uFF1A${errorText(error)}`);
      }
    } else {
      try {
        const records = sameNameRecords(await api.listDnsRecords(zone.zoneId, host), host);
        if (records.length > 0) {
          result.errors.push(`\u5171\u4EAB Tunnel \u4E0D\u5B58\u5728\uFF0C\u4F46 DNS \u8BB0\u5F55 ${host} \u4ECD\u5B58\u5728 ${records.length} \u6761\u540C\u540D\u8BB0\u5F55\uFF0C\u65E0\u6CD5\u786E\u8BA4\u79FB\u9664DNS\uFF1B\u8BF7\u5148\u5728 Cloudflare \u63A7\u5236\u53F0\u6838\u5BF9\u540E\u91CD\u8BD5\u3002`);
        }
      } catch (error) {
        rethrowEarlyAbort(error);
        result.errors.push(`\u5171\u4EAB Tunnel \u4E0D\u5B58\u5728\uFF0C\u8BFB\u53D6\u540C\u540D DNS \u8BB0\u5F55\u5931\u8D25\uFF0C\u65E0\u6CD5\u786E\u8BA4\u79FB\u9664DNS\uFF1A${errorText(error)}`);
      }
    }
    try {
      const apps = await api.listAccessApplications(zone.accountId, host);
      if (apps.length > 1) {
        result.accessAppSkipped = "ambiguous-destinations";
      } else if (apps.length === 1) {
        const app = apps[0];
        if (app?.type !== "self_hosted") {
          result.accessAppSkipped = "not-managed";
        } else {
          const destinationCheck = checkSingleHostDestination(app, host);
          if (destinationCheck !== "ok") {
            result.accessAppSkipped = destinationCheck;
          } else {
            let owned = false;
            let checked = true;
            if (recordedAccessAppId !== "") {
              owned = app.id === recordedAccessAppId;
            } else if (typeof app.id === "string" && app.id !== "" && isManagedAccessAppSignature(app, host, displayName)) {
              try {
                const policies = await api.listAccessPolicies(zone.accountId, app.id);
                owned = policies.length === 1 && isManagedAccessPolicy(policies[0], displayName);
              } catch (error) {
                rethrowEarlyAbort(error);
                checked = false;
                result.errors.push(`\u8BFB\u53D6 Access \u5E94\u7528\u7B56\u7565\u5931\u8D25\uFF1A${errorText(error)}`);
              }
            }
            if (!owned) {
              result.accessAppSkipped = checked ? "not-managed" : "not-managed-or-ambiguous";
            } else {
              try {
                result.cloudMutationStarted = true;
                await api.deleteAccessApplication(zone.accountId, app.id);
                result.accessAppDeleted = true;
              } catch (error) {
                if (isNotFound(error)) result.accessAppDeleted = true;
                else result.errors.push(`\u5220\u9664 Access \u5E94\u7528\u5931\u8D25\uFF1A${errorText(error)}`);
              }
            }
          }
        }
      }
    } catch (error) {
      rethrowEarlyAbort(error);
      result.errors.push(`\u67E5\u627E Access \u5E94\u7528\u5931\u8D25\uFF1A${errorText(error)}`);
    }
    throwIfPreMutationAborted();
    return result;
  });
}
function sameNameRecords(records, hostname) {
  return records.filter((record) => typeof record?.name === "string" && record.name.toLowerCase().replace(/\.$/, "") === hostname);
}
function assertDnsAvailable(hostname, records, target) {
  if (records.length > 1) {
    throw new CloudflareApiError(
      `DNS \u8BB0\u5F55 ${hostname} \u5B58\u5728\u591A\u6761\u540C\u540D\u8BB0\u5F55\uFF1B\u8BF7\u5148\u5728 Cloudflare \u53EA\u4FDD\u7559\u4E00\u6761\u540E\u91CD\u8BD5\u3002`,
      { code: "dns-conflict" }
    );
  }
  if (records.length === 0) return;
  const record = records[0];
  const content = typeof record.content === "string" ? record.content.toLowerCase().replace(/\.$/, "") : "";
  if (target === null || record.type !== "CNAME" || content !== target) {
    throw new CloudflareApiError(
      `DNS \u8BB0\u5F55 ${hostname} \u5DF2\u5B58\u5728\u4E14\u6307\u5411\u5176\u4ED6\u76EE\u6807\uFF08${record.type ?? "?"} ${record.content ?? "?"}\uFF09\u3002\u8BF7\u5148\u5728 Cloudflare \u63A7\u5236\u53F0\u786E\u8BA4\u6216\u79FB\u9664\u8FD9\u6761\u8BB0\u5F55\u540E\u91CD\u8BD5\u3002`,
      { code: "dns-conflict" }
    );
  }
}
export {
  CloudflareApiError,
  DEFAULT_CLOUDFLARE_API_BASE,
  DISPLAY_NAME,
  INGRESS_SYNC_TIMEOUT_MS,
  LEGACY_DISPLAY_NAMES,
  LEGACY_SHARED_TUNNEL_NAMES,
  SHARED_TUNNEL_NAME,
  accessIncludeRules,
  cleanupCloudflare,
  createCloudflareClient,
  normalizeCloudflareApiToken,
  normalizePublicHostname,
  provisionCloudflare,
  removePublishedApplication,
  syncCloudflareIngress,
  tunnelNameFor,
  withPublishedApplication
};
