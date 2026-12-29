import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

/** Signs in the way Claude does, then uses the connector. */
export async function connect(app: { url: string }, code: string) {
  const redirect = 'https://claude.ai/api/mcp/auth_callback';
  const meta = await (await fetch(`${app.url}/.well-known/oauth-authorization-server`)).json() as any;
  const client = await (await fetch(meta.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) })).json() as any;
  const verifier = randomBytes(32).toString('base64url');
  const authorize = `${meta.authorization_endpoint}?${new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: redirect, state: 'st',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: `${app.url}/mcp` })}`;
  const html = await (await fetch(authorize)).text();
  const request = html.match(/name="request" value="([^"]+)"/)![1]!;
  const submit = (value: string) => fetch(`${app.url}/link`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ request, code: value }) });
  const wrong = await submit('AAAA-AAAA');
  assert.equal(wrong.status, 400);
  const ok = await submit(code);
  assert.equal(ok.status, 302);
  const back = new URL(ok.headers.get('location')!);
  assert.equal(back.searchParams.get('state'), 'st');
  const exchange = (form: Record<string, string>) => fetch(meta.token_endpoint, { method: 'POST', body: new URLSearchParams({ client_id: client.client_id, ...form }) });
  const grant = { grant_type: 'authorization_code', code: back.searchParams.get('code')!, code_verifier: verifier, redirect_uri: redirect };
  const tokens = await (await exchange(grant)).json() as any;
  assert.equal((await exchange(grant)).status, 400, 'a sign-in code works once');
  return { tokens, exchange };
}

export async function mcp(app: { url: string }, token: string) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }) as any);
  return { client, call: async (name: string, args = {}) => {
    const r = await client.callTool({ name, arguments: args }) as any;
    return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
  } };
}
