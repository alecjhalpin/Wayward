// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { cleanKey, KeyStore, listModels, type Cipher } from '../src/main/keys.ts';

/** A reversible stand-in for safeStorage, so the test can see nothing is stored in plain text. */
const fake: Cipher = {
  available: () => true,
  encrypt: (plain) => Buffer.from(Buffer.from(plain, 'utf8').map((b) => b ^ 0x5a)),
  decrypt: (data) => Buffer.from(data.map((b) => b ^ 0x5a)).toString('utf8'),
};

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-keys-'));

describe('KeyStore', () => {
  it('stores keys encrypted and reads them back after a restart', () => {
    const dir = tmp();
    const a = new KeyStore(dir, fake);
    assert.ok(a.set('OPENROUTER_API_KEY', 'sk-or-secret'));
    const raw = fs.readFileSync(path.join(dir, 'endpoint-keys.json'), 'utf8');
    assert.ok(!raw.includes('sk-or-secret'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'endpoint-keys.json')).mode & 0o777, 0o600);
    const b = new KeyStore(dir, fake);
    assert.deepEqual(b.names(), ['OPENROUTER_API_KEY']);
    assert.equal(b.get('OPENROUTER_API_KEY'), 'sk-or-secret');
    assert.deepEqual(b.all(), { OPENROUTER_API_KEY: 'sk-or-secret' });
    assert.ok(b.set('OPENROUTER_API_KEY', null));
    assert.deepEqual(new KeyStore(dir, fake).names(), []);
  });

  it('refuses bad names and stores nothing without an OS keystore', () => {
    const dir = tmp();
    assert.ok(!new KeyStore(dir, fake).set('../evil', 'x'));
    const none = new KeyStore(dir, { ...fake, available: () => false });
    assert.ok(!none.set('DEEPSEEK_API_KEY', 'sk-x'));
    assert.deepEqual(none.names(), []);
  });
});

describe('cleanKey', () => {
  it('trims and drops a Bearer prefix; refuses empty or spaced keys', () => {
    assert.equal(cleanKey('  sk-abc  '), 'sk-abc');
    assert.equal(cleanKey('Bearer sk-abc'), 'sk-abc');
    assert.equal(cleanKey(''), null);
    assert.equal(cleanKey('sk abc'), null);
    assert.equal(cleanKey('a'.repeat(2000)), null);
    assert.equal(cleanKey(undefined), null);
  });
});

describe('listModels', () => {
  async function serve(handler: http.RequestListener): Promise<{ url: string; close: () => void }> {
    const server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
  }

  it('reads OpenAI-style and Gemini-style lists, sorted', async () => {
    let auth: string | undefined;
    const s = await serve((req, res) => {
      auth = req.headers.authorization;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'z-model' }, { id: 'models/a-model' }, { id: 'z-model' }, { id: 'text-embedding-3-small' }, { id: 'gemini-decision-2' }] }));
    });
    try {
      const r = await listModels(s.url, 'sk-1', `${s.url}/v1/models`);
      assert.deepEqual(r, { ok: true, models: ['a-model', 'z-model'] });
      assert.equal(auth, 'Bearer sk-1');
    } finally {
      s.close();
    }
  });

  it('says when the key is refused', async () => {
    const s = await serve((_req, res) => {
      res.writeHead(401);
      res.end('{}');
    });
    try {
      const r = await listModels(s.url, 'bad', `${s.url}/v1/models`);
      assert.equal(r.ok, false);
      assert.match((r as { error: string }).error, /didn’t accept this key/);
      const n = await listModels(s.url, undefined, `${s.url}/v1/models`);
      assert.match((n as { error: string }).error, /needs an API key/);
    } finally {
      s.close();
    }
  });

  it('refuses an address that is not http(s)', async () => {
    const r = await listModels('file:///etc', undefined, 'file:///etc/models');
    assert.equal(r.ok, false);
  });
});
