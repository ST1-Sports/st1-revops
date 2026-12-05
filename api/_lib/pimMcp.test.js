import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { callPimTool, resetPimMcpCircuit } from './pimMcp.js';
import { configurePimMcp } from './pimMcp.mock.js';

const realFetch = globalThis.fetch;
let respond = null;
let calls = 0;
let lastId = null;
globalThis.fetch = async (url, opts) => {
  calls += 1;
  lastId = JSON.parse(opts.body).id;
  return respond(url, opts);
};
after(() => { globalThis.fetch = realFetch; configurePimMcp(false); });

const rpc = (result, { type = 'application/json' } = {}) => ({
  ok: true,
  status: 200,
  headers: { get: () => type },
  json: async () => ({ jsonrpc: '2.0', id: lastId, result }),
  text: async () => `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: lastId, result })}\n\n`,
});
const status = code => ({ ok: code < 400, status: code, headers: { get: () => 'application/json' }, json: async () => ({}) });
const textResult = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

describe('callPimTool', () => {
  beforeEach(() => {
    configurePimMcp(true);
    resetPimMcpCircuit();
    calls = 0;
  });

  it('returns the JSON result of a tools/call', async () => {
    respond = (url, opts) => {
      const body = JSON.parse(opts.body);
      assert.equal(url, 'https://pim.test/api/mcp');
      assert.equal(body.method, 'tools/call');
      assert.equal(opts.headers.Authorization, 'Bearer pim_mcp_test');
      return rpc(textResult({ total: 1 }));
    };
    assert.deepEqual(await callPimTool('search_products', { query: 'x' }), { total: 1 });
  });

  it('reads an SSE response', async () => {
    respond = () => rpc(textResult({ ok: 1 }), { type: 'text/event-stream' });
    assert.deepEqual(await callPimTool('list_vendors'), { ok: 1 });
  });

  it('maps HTTP errors to codes', async () => {
    for (const [code, want] of [[401, 'pim_auth'], [403, 'pim_auth'], [429, 'pim_rate_limited'], [404, 'pim_http']]) {
      respond = () => status(code);
      await assert.rejects(callPimTool('get_pricing', {}), { code: want });
    }
  });

  it('reports JSON-RPC errors and tool errors, including plain-text ones', async () => {
    respond = () => ({ ...rpc(null), json: async () => ({ jsonrpc: '2.0', id: lastId, error: { message: 'bad' } }) });
    await assert.rejects(callPimTool('get_pricing', {}), { code: 'pim_rpc' });
    respond = () => rpc({ content: [{ type: 'text', text: JSON.stringify({ message: 'db down' }) }], isError: true });
    await assert.rejects(callPimTool('get_pricing', {}), { code: 'pim_tool_error', message: /db down/ });
    respond = () => rpc({ content: [{ type: 'text', text: 'Input validation error: skus required' }], isError: true });
    await assert.rejects(callPimTool('get_pricing', {}), { code: 'pim_tool_error', message: /skus required/ });
  });

  it('fails fast for a while after a network error or 5xx', async () => {
    respond = () => { throw new TypeError('fetch failed'); };
    await assert.rejects(callPimTool('search_products', {}), TypeError);
    await assert.rejects(callPimTool('search_products', {}), { code: 'pim_unavailable' });
    assert.equal(calls, 1);

    resetPimMcpCircuit();
    respond = () => status(502);
    await assert.rejects(callPimTool('search_products', {}), { code: 'pim_http' });
    await assert.rejects(callPimTool('search_products', {}), { code: 'pim_unavailable' });
  });

  it('rejects an answer to a different request, or a non-JSON page', async () => {
    respond = () => ({ ...rpc(textResult({})), json: async () => ({ jsonrpc: '2.0', id: -5, result: textResult({}) }) });
    await assert.rejects(callPimTool('get_pricing', {}), { code: 'pim_rpc', message: /different request/ });
    respond = () => ({ ...rpc(null), json: async () => { throw new SyntaxError('Unexpected token <'); } });
    await assert.rejects(callPimTool('get_pricing', {}), { code: 'pim_rpc' });
  });

  it("doesn't open the circuit for a timeout shortened by the caller's budget", async () => {
    respond = () => { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; };
    await assert.rejects(callPimTool('get_pricing', {}, { timeoutMs: 3000 }), { name: 'TimeoutError' });
    respond = () => rpc(textResult({ ok: 1 }));
    assert.deepEqual(await callPimTool('get_pricing', {}), { ok: 1 });
    respond = () => { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; };
    await assert.rejects(callPimTool('get_pricing', {}), { name: 'TimeoutError' });
    await assert.rejects(callPimTool('get_pricing', {}), { code: 'pim_unavailable' });
  });

  it("doesn't open the circuit when a slow call was allowed to be slow", async () => {
    respond = () => { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; };
    await assert.rejects(
      callPimTool('search_products', {}, { timeoutMs: 15000, timeoutMarksDown: false }),
      { name: 'TimeoutError' },
    );
    respond = () => rpc(textResult({ ok: 1 }));
    assert.deepEqual(await callPimTool('get_pricing', {}), { ok: 1 });
  });

  it('is not configured without URL and key', async () => {
    configurePimMcp(false);
    await assert.rejects(callPimTool('search_products', {}), { code: 'pim_not_configured' });
  });
});
