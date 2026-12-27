import assert from 'node:assert/strict';
import test from 'node:test';
import { runWebTool } from '../web.js';

test('concurrent searches share a lookup, and news refreshes before general results', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const requests = t.mock.method(globalThis, 'fetch', async url => {
    const host = new URL(url).hostname;
    return new Response('<rss><item><title>' + host + '</title></item></rss>');
  });
  const results = await Promise.all([runWebTool('gündem'), runWebTool('gündem')]);
  assert.equal(results[0], results[1]);
  assert.match(results[0], /news.google.com/);
  assert.equal(requests.mock.callCount(), 1);
  assert.match(await runWebTool('Ankara tarihi'), /www.bing.com/);
  now += 31000;
  await runWebTool('gündem');
  await runWebTool('Ankara tarihi');
  assert.equal(requests.mock.callCount(), 3);
  now += 30000;
  await runWebTool('Ankara tarihi');
  assert.equal(requests.mock.callCount(), 4);
});

test('failed searches and empty results can be retried immediately', async t => {
  let online = false;
  const requests = t.mock.method(globalThis, 'fetch', async () => {
    if (!online) throw new Error('offline');
    return new Response('<rss><item><title>Sonuç</title></item></rss>');
  });
  assert.match(await runWebTool('bisiklet'), /bulunamadı/);
  online = true;
  assert.match(await runWebTool('bisiklet'), /Sonuç/);
  assert.equal(requests.mock.callCount(), 4);
});

test('a forecast can expire while cached coordinates remain valid', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let locations = 0;
  let forecasts = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('geocoding-api')) {
      locations++;
      return Response.json({ results: [{ name: 'Ankara', latitude: 39.9, longitude: 32.8 }] });
    }
    forecasts++;
    if (forecasts === 1) return new Response('', { status: 503 });
    return Response.json({
      current: { temperature_2m: 16, apparent_temperature: 15, relative_humidity_2m: 40, wind_speed_10m: 5, weather_code: 0 },
      daily: { temperature_2m_max: [20], temperature_2m_min: [9], precipitation_probability_max: [10] },
    });
  });
  assert.match(await runWebTool('Ankara hava'), /503/);
  const weather = await runWebTool('Ankara hava');
  assert.match(weather, /Ankara: şu an 16°C/);
  assert.match(weather, /en düşük 9°C, en yüksek 20°C/);
  assert.equal(await runWebTool('Ankara kaç derece?'), weather);
  assert.equal(forecasts, 2);
  now += 121000;
  await runWebTool('Ankara hava');
  assert.equal(forecasts, 3);
  assert.equal(locations, 1);
});
