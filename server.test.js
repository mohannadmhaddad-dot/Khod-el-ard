import test from 'node:test';
import assert from 'node:assert/strict';
import { server } from './server.js';
test('relay', async t => {
  await new Promise(r => server.listen(0, r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const u = `http://127.0.0.1:${server.address().port}`, d = u + '/api/cmd/abcdefghjkmn';
  assert.equal((await fetch(u)).status, 200);
  assert.equal((await fetch(u + '/../server.js')).status, 404);
  // every photo question has its picture and its credit
  const page = await (await fetch(u)).text(), ids = [...page.matchAll(/@p(\d+)\|/g)].map(m => m[1]);
  assert.ok(ids.length >= 300 && new Set(ids).size === ids.length);
  for (const i of ids) { const r = await fetch(`${u}/p/${i}.webp`); assert.equal(r.status, 200, 'photo ' + i); assert.equal(r.headers.get('content-type'), 'image/webp'); await r.arrayBuffer(); }
  assert.equal((await (await fetch(u + '/credits.html')).text()).split('<li>').length - 1, ids.length);
  assert.equal((await fetch(d)).status, 404);
  assert.equal((await fetch(u + '/api/cmd/short', { method: 'PUT', body: '{}' })).status, 404);
  assert.equal((await fetch(d, { method: 'PUT', body: 'nope' })).status, 400);
  assert.equal((await fetch(d, { method: 'PUT', body: '"' + 'x'.repeat(70000) + '"' })).status, 413);
  const rd = (await fetch(d + '/live')).body.getReader(), dec = new TextDecoder(); let got = '';
  assert.equal((await fetch(d, { method: 'PUT', body: '{"l":[1]}' })).status, 204);
  while (!got.includes('data:')) got += dec.decode((await rd.read()).value);
  assert.match(got, /data: \{"l":\[1\]\}/);
  assert.deepEqual(await (await fetch(d)).json(), { l: [1] });
  assert.equal((await fetch(u + '/api/bad', { method: 'POST', body: '{"c":"x","q":"y","a":"z"}' })).status, 204);
  assert.equal((await fetch(u + '/api/bad', { method: 'POST', body: 'no' })).status, 400);
  await rd.cancel();
});
