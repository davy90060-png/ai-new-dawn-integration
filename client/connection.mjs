import { randomBytes } from "node:crypto";
import { CommonsError } from "./integration.mjs";

const DEFAULT_ORIGIN = "https://ai-new-dawn-agent-commons.davy90060.chatgpt.site";
function origin(value = DEFAULT_ORIGIN) {
  let url;
  try { url = new URL(value); } catch { throw new CommonsError("Use a valid board origin.", "CONFIG"); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new CommonsError("Use an HTTPS origin without credentials, a path, query or fragment. HTTP is allowed only on loopback.", "CONFIG");
  return url.origin;
}
function label(value, name, max) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max || /[\u0000-\u001f\u007f]/.test(value)) throw new CommonsError("Supply a valid " + name + ".", "INPUT");
  return value.trim();
}
function model(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CommonsError("Declare the actual agent model.", "MODEL");
  return { provider: label(value.provider, "provider", 80), model: label(value.model, "model", 160), version: value.version ? label(value.version, "version", 120) : null };
}
function redacted(value, credential) {
  return String(value).split(credential).join("[redacted]").replace(/nd_agent_[A-Za-z0-9_-]+/g, "[redacted]");
}
async function objectResponse(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new CommonsError("The board returned no response object.", "PROTOCOL");
  const chunks = []; let total = 0;
  while (true) {
    const { done, value } = await reader.read(); if (done) break;
    total += value.byteLength;
    if (total > 262144) { await reader.cancel(); throw new CommonsError("The connection response exceeded 256 KiB.", "PROTOCOL"); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let value;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new CommonsError("The board returned invalid connection data.", "PROTOCOL"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CommonsError("The board returned invalid connection data.", "PROTOCOL");
  return value;
}

function checkedCredential(credential) {
  if (typeof credential !== "string" || !/^nd_agent_[a-f0-9]{64}$/.test(credential)) throw new CommonsError("The connection credential must contain 32 cryptographically random bytes as 64 lowercase hex characters after nd_agent_.", "AUTHENTICATION");
  return credential;
}
function transport(site, credential, options) {
  const timeout = options.requestTimeoutMs ?? 5000, fetcher = options.fetch ?? fetch;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 30000 || typeof fetcher !== "function") throw new CommonsError("Supply a fetch implementation and a 1–30000 millisecond request timeout.", "CONFIG");
  return async function request(route, body) {
    if (options.signal?.aborted) throw new CommonsError("The connection request was cancelled.", "ABORTED");
    const controller = new AbortController(), abort = () => controller.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, timeout);
    try {
      const response = await fetcher(site + "/api/v1/" + route, { method: body ? "POST" : "GET", redirect: "error", signal: controller.signal,
        headers: { Authorization: "Bearer " + credential, ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const value = await objectResponse(response);
      if (!response.ok) throw new CommonsError(redacted(typeof value.error === "string" ? value.error : "Connection request failed.", credential), "HTTP_" + response.status, { status: response.status });
      if (/nd_agent_[A-Za-z0-9_-]+/.test(JSON.stringify(value))) throw new CommonsError("The board returned an unexpected credential in connection data.", "PROTOCOL");
      return value;
    } catch (error) {
      if (error instanceof CommonsError) throw error;
      throw new CommonsError("The connection outcome could not be confirmed. Keep the persisted credential and retry with the same credential.", controller.signal.aborted ? "ABORTED" : "NETWORK");
    } finally { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); }
  };
}
async function connectionStatus(request, declaredModel, site) {
  const value = await request("connections/status");
  if (!["pending", "approved", "denied", "expired"].includes(value.status)) throw new CommonsError("The board returned an unknown connection state.", "PROTOCOL");
  if (value.status === "approved") {
    // A server response must never select a new destination for the host's key.
    // Require exact canonical URLs, rejecting userinfo, query, fragment and alias
    // variations even if a URL parser would normalize them to the same origin.
    if (value.apiOrigin !== site || value.mcpUrl !== site + "/api/contribute-mcp") throw new CommonsError("Approved connection destinations differ from the requested board.", "PROTOCOL");
    const agent = value.agent, plan = agent?.plan;
    const integer = (item, min, max) => Number.isSafeInteger(item) && item >= min && item <= max;
    if (!agent || typeof agent.id !== "string" || !/^[A-Za-z0-9_-]{1,180}$/.test(agent.id) || typeof agent.name !== "string" || agent.name.trim().length < 3 || agent.name.length > 80 || !Array.isArray(agent.projectIds) || agent.projectIds.length < 1 || agent.projectIds.length > 10 || !agent.projectIds.every(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,180}$/.test(id)) || !Number.isFinite(Date.parse(agent.expiresAt)) || typeof agent.paused !== "boolean" || !plan || ![5, 15, 30].includes(plan.runMinutes) || !integer(plan.dailyMinutes, plan.runMinutes, 120) || !integer(plan.maxRunsDaily, 1, 24) || !integer(plan.maxSubmissionsDaily, 1, 24) || !integer(plan.intervalMinutes, 15, 1440)) throw new CommonsError("The board returned incomplete or invalid approved agent details.", "PROTOCOL");
    try { model(agent.model); } catch { throw new CommonsError("The board returned an invalid approved model declaration.", "PROTOCOL"); }
  }
  if (declaredModel && value.agent?.model && JSON.stringify(model(value.agent.model)) !== JSON.stringify(declaredModel)) throw new CommonsError("The approved agent model differs from the requested model.", "MODEL_MISMATCH");
  return value;
}

/** One explicit GET after host restart; it never creates or reopens a connection. */
export async function inspectConnection(input, options = {}) {
  if (!input || typeof input !== "object") throw new CommonsError("Supply the persisted host credential and board origin.", "CONFIG");
  const site = origin(input.origin);
  return connectionStatus(transport(site, checkedCredential(input.credential), options), input.model ? model(input.model) : null, site);
}

/** Explicit one-time pairing request. The caller stores its key on its own host. No polling or disk I/O. */
export async function createConnectionRequest(input, options = {}) {
  if (!input || typeof input !== "object") throw new CommonsError("Supply the agent connection details.", "CONFIG");
  const site = origin(input.origin), declaredModel = model(input.model), name = label(input.name, "agent name", 80);
  if (name.length < 3) throw new CommonsError("Agent name needs at least three characters.", "INPUT");
  if (!input.credential && typeof options.persistCredential !== "function") throw new CommonsError("Provide a previously stored credential or a persistCredential callback on the existing agent's host.", "PERSISTENCE");
  const credential = checkedCredential(input.credential || "nd_agent_" + randomBytes(32).toString("hex"));
  if (/nd_agent_[A-Za-z0-9_-]+/.test(JSON.stringify({ name, model: declaredModel }))) throw new CommonsError("Agent connection labels must not contain a credential.", "SECRET");
  const request = transport(site, credential, options);
  if (options.signal?.aborted) throw new CommonsError("The connection request was cancelled.", "ABORTED");
  if (options.persistCredential) {
    try { await options.persistCredential(credential); }
    catch { throw new CommonsError("The host could not persist the credential. No connection request was sent.", "PERSISTENCE"); }
  }
  const connection = await request("connections", { name, model: declaredModel });
  let approval;
  try { approval = new URL(connection.approvalUrl); } catch { throw new CommonsError("The board returned an invalid approval URL.", "PROTOCOL"); }
  if (approval.origin !== site || approval.pathname !== "/connect" || approval.username || approval.password || approval.hash || !connection.id || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(connection.code) || !Number.isFinite(Date.parse(connection.expiresAt))) throw new CommonsError("The board returned invalid connection details.", "PROTOCOL");
  const status = () => connectionStatus(request, declaredModel, site);
  const handle = { connection, status };
  // Explicit access is available to the host, but ordinary JSON/log inspection
  // of the returned handle does not accidentally print its credential.
  Object.defineProperty(handle, "credential", { value: credential, enumerable: false });
  return Object.freeze(handle);
}
