/**
 * Client for the ST1 PIM's read-only MCP server (pim-backend POST /api/mcp).
 *
 * One JSON-RPC `tools/call` per HTTP request: the server is stateless, so no
 * initialize handshake or session is needed. Auth is a static MCP key created
 * on the PIM's Settings page (Dev only), sent as a bearer token. The key stays
 * server-side (Vercel env), never in the browser.
 *
 *   PIM_MCP_URL  e.g. https://api-pim.st1sports.com/api/mcp
 *   PIM_MCP_KEY  pim_mcp_…
 *
 * Every tool on the server is read-only; nothing here can change PIM data.
 */

export const PIM_MCP_TIMEOUT_MS = 8000;
// After a timeout, network error or 5xx, calls fail fast for this long instead of each
// waiting out its own timeout (so a hanging PIM can't push an agent past its deadline).
export const PIM_MCP_COOLDOWN_MS = 60_000;

let requestId = 0;
let downUntil = 0;

/** For tests: forget a previous outage. */
export function resetPimMcpCircuit() {
  downUntil = 0;
}

export function isPimMcpConfigured() {
  return Boolean(process.env.PIM_MCP_URL && process.env.PIM_MCP_KEY);
}

function pimError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** The JSON-RPC message of a response: JSON, or the last `data:` line of an SSE stream. */
async function readRpcMessage(res, name) {
  try {
    const type = res.headers?.get?.('content-type') || '';
    if (type.includes('text/event-stream')) {
      const text = await res.text();
      const data = text
        .split(/\r?\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trim())
        .filter(Boolean)
        .pop();
      return data ? JSON.parse(data) : null;
    }
    return await res.json();
  } catch {
    // e.g. a proxy's HTML error page instead of JSON-RPC
    throw pimError('pim_rpc', `ST1 PIM ${name} returned something that isn't JSON-RPC`);
  }
}

/**
 * Calls one PIM MCP tool and returns its JSON result. Throws with err.code:
 * pim_not_configured | pim_unavailable | pim_auth | pim_rate_limited | pim_http | pim_rpc |
 * pim_tool_error. Timeouts and network errors propagate as they are (callers fall back) and
 * open the circuit: for PIM_MCP_COOLDOWN_MS every call throws pim_unavailable at once.
 */
export async function callPimTool(name, args = {}, { timeoutMs = PIM_MCP_TIMEOUT_MS, timeoutMarksDown = true } = {}) {
  if (!isPimMcpConfigured()) {
    throw pimError('pim_not_configured', 'ST1 PIM is not configured (PIM_MCP_URL / PIM_MCP_KEY).');
  }
  if (Date.now() < downUntil) {
    throw pimError('pim_unavailable', 'ST1 PIM was unreachable a moment ago; using the fallback.');
  }
  const id = ++requestId;
  let res;
  try {
    res = await fetch(process.env.PIM_MCP_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.PIM_MCP_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // A timeout we shortened ourselves (a caller's time budget running out) says
    // nothing about the PIM's health; a network error or a full-length timeout does.
    // So does a slow call that was allowed to be slow (a search checked against the
    // request): it says nothing about the PIM being down for every other tool.
    const budgetCut = err?.name === 'TimeoutError' && (timeoutMs < PIM_MCP_TIMEOUT_MS || !timeoutMarksDown);
    if (!budgetCut) downUntil = Date.now() + PIM_MCP_COOLDOWN_MS;
    throw err;
  }
  if (res.status >= 500) downUntil = Date.now() + PIM_MCP_COOLDOWN_MS;
  if (res.status === 401 || res.status === 403) {
    throw pimError('pim_auth', `ST1 PIM rejected the MCP key (${res.status})`);
  }
  if (res.status === 429) throw pimError('pim_rate_limited', 'ST1 PIM rate limit reached');
  if (!res.ok) throw pimError('pim_http', `ST1 PIM ${name} failed (HTTP ${res.status})`);

  const message = await readRpcMessage(res, name);
  if (message && message.id != null && message.id !== id) {
    throw pimError('pim_rpc', `ST1 PIM ${name} answered a different request`);
  }
  if (!message || message.error) {
    throw pimError('pim_rpc', `ST1 PIM ${name}: ${message?.error?.message || 'empty response'}`);
  }
  const text = (message.result?.content || []).find(c => c?.type === 'text')?.text;
  let data = null;
  let parsed = true;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    parsed = false;
  }
  if (message.result?.isError) {
    // Argument errors from the MCP SDK come back as plain text, not JSON
    const why = parsed ? (data?.message || data?.error) : text;
    throw pimError('pim_tool_error', `ST1 PIM ${name}: ${String(why || 'lookup failed').slice(0, 300)}`);
  }
  if (!parsed) throw pimError('pim_rpc', `ST1 PIM ${name} returned unreadable data`);
  return data;
}
