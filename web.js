// İnternet araçları: hava durumu (Open-Meteo) ve web araması (Bing RSS + Google News RSS + Wikipedia).
// Hepsi anahtarsız çalışır.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
// Sorguda yer adi yoksa kullanilan varsayilan konum (config.json'dan degistirilemez; buradan duzenleyin).
const DEFAULT_PLACE = { name: 'İstanbul', lat: 41.0082, lon: 28.9784 };

const WMO = {
  0: 'Açık', 1: 'Az bulutlu', 2: 'Parçalı bulutlu', 3: 'Çok bulutlu',
  45: 'Sisli', 48: 'Sisli', 51: 'Hafif çisenti', 53: 'Çisenti', 55: 'Yoğun çisenti',
  56: 'Dondurucu çisenti', 57: 'Dondurucu çisenti', 61: 'Hafif yağmurlu', 63: 'Yağmurlu',
  65: 'Şiddetli yağmurlu', 66: 'Dondurucu yağmur', 67: 'Dondurucu yağmur', 71: 'Hafif kar',
  73: 'Kar yağışlı', 75: 'Yoğun kar', 77: 'Kar taneleri', 80: 'Hafif sağanak', 81: 'Sağanak yağış',
  82: 'Şiddetli sağanak', 85: 'Kar sağanağı', 86: 'Yoğun kar sağanağı', 95: 'Gök gürültülü fırtına',
  96: 'Dolu fırtınası', 99: 'Dolu fırtınası',
};

const WEATHER_RE = /(hava|yağmur|yağacak|yağış|sıcaklık|sıcak|soğuk|nem|rüzg[aâ]r|derece|güneş|kar yağ|kaç derece|don olur)/i;
const NEWS_RE = /(haber|son dakika|gündem|gundem|seçim|secim|deprem|maç|mac|skor|transfer|ne oldu|gelişme|gelisme|duyurdu|açıkladı|acikladi)/i;

const STOP = new Set([
  'hava', 'havası', 'havasi', 'durumu', 'durum', 'nasıl', 'nasil', 'ne', 'kaç', 'kac', 'derece',
  'sıcaklık', 'sicaklik', 'sıcak', 'sicak', 'soğuk', 'soguk', 'bugün', 'bugun', 'yarın', 'yarin',
  'şimdi', 'simdi', 'için', 'icin', 'acaba', 'söyler', 'soyler', 'mısın', 'misin', 'musun', 'müsün',
  'yağmur', 'yagmur', 'yağacak', 'yagacak', 'yağış', 'yagis', 'nem', 'rüzgar', 'rüzgâr', 'ruzgar',
  'güneş', 'gunes', 'güneşli', 'gunesli', 'mı', 'mi', 'mu', 'mü', 've', 'de', 'da', 'ta', 'te', 'ki',
  'bir', 'bana', 'lütfen', 'lutfen', 'hakkında', 'hakkinda', 'gibi', 'kar', 'yağar', 'yagar',
  'olacak', 'olur', 'çok', 'cok', 'az', 'sen', 'misin', 'ya', 'oldu', 'olmuş', 'olmus',
]);

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripTags(s) {
  return decodeEntities(String(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export function isWeatherQuery(q) {
  return WEATHER_RE.test(q);
}

// Only cache public tool results in memory. Share pending requests too, but
// let the next caller retry a failed or empty lookup immediately.
const lookups = new Map();
async function cachedLookup(key, ttlMs, load) {
  if (key.length > 1024) return load();
  const prior = lookups.get(key);
  if (prior && prior.expires > Date.now()) return prior.promise;
  if (lookups.size >= 128) lookups.delete(lookups.keys().next().value);
  const entry = { promise: load(), expires: Infinity };
  lookups.set(key, entry);
  try {
    const result = await entry.promise;
    if (result) entry.expires = Date.now() + ttlMs;
    return result;
  } finally {
    if (entry.expires === Infinity && lookups.get(key) === entry) lookups.delete(key);
  }
}

async function geocode(place) {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(place)}&count=1&language=tr&format=json`;
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) return null;
  const d = await r.json();
  const g = d.results?.[0];
  if (!g) return null;
  const name = [g.name, g.admin1 && g.admin1 !== g.name ? g.admin1 : '', g.country && !g.country.includes('Türkiye') ? g.country : '']
    .filter(Boolean)
    .join(' / ');
  return { name, lat: g.latitude, lon: g.longitude };
}

async function weather(q) {
  let place = DEFAULT_PLACE;
  const tokens = q
    .toLowerCase()
    .replace(/[?!.,;:()]/g, ' ')
    .split(/\s+/)
    .map((t) => t.split(/['’]/)[0])
    .filter(Boolean);
  const cands = tokens.filter((t) => t.length > 1 && !STOP.has(t) && !/^\d+$/.test(t));
  const tries = [];
  if (cands.length) tries.push(cands.join(' '));
  for (const c of cands) if (!tries.includes(c)) tries.push(c);
  for (const t of tries) {
    try {
      const g = await cachedLookup('place:' + t, 3600000, () => geocode(t));
      if (g) {
        place = g;
        break;
      }
    } catch {}
  }

  const key = JSON.stringify([place.lat, place.lon, place.name]);
  return cachedLookup('forecast:' + key, 120000, () => forecast(place));
}

async function forecast(place) {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${place.lat}&longitude=${place.lon}` +
    `&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m` +
    `&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=1`;
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('Open-Meteo HTTP ' + r.status);
  const d = await r.json();
  const c = d.current || {};
  if (!Number.isFinite(c.temperature_2m)) throw new Error('Open-Meteo: eksik sıcaklık verisi');
  const day = d.daily || {};
  const desc = WMO[c.weather_code] || 'bilinmiyor';
  const parts = [
    `${place.name}: şu an ${Math.round(c.temperature_2m)}°C (hissedilen ${Math.round(c.apparent_temperature)}°C), ${desc}, nem %${Math.round(c.relative_humidity_2m)}, rüzgar ${Math.round(c.wind_speed_10m)} km/sa.`,
  ];
  if (Number.isFinite(day.temperature_2m_max?.[0]) && Number.isFinite(day.temperature_2m_min?.[0])) {
    parts.push(
      `Bugün en düşük ${Math.round(day.temperature_2m_min[0])}°C, en yüksek ${Math.round(day.temperature_2m_max[0])}°C, yağış ihtimali %${day.precipitation_probability_max?.[0] ?? 0}.`,
    );
  }
  return 'Hava durumu (Open-Meteo): ' + parts.join(' ');
}

function parseRss(xml) {
  const out = [];
  for (const m of xml.matchAll(/<item[^>]*>([\s\S]*?)<\/item>/g)) {
    const b = m[1];
    const pick = (tag) => {
      const mm = b.match(new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)<\\/' + tag + '>'));
      return mm ? stripTags(mm[1].replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '')) : '';
    };
    out.push({ title: pick('title'), desc: pick('description'), source: pick('source'), date: pick('pubDate') });
  }
  return out;
}

async function bingSearch(q) {
  const url = 'https://www.bing.com/search?q=' + encodeURIComponent(q) + '&format=rss&setlang=tr&cc=TR';
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'tr-TR,tr;q=0.9' },
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) return [];
  return parseRss(await r.text()).slice(0, 6);
}

async function gnewsSearch(q) {
  const url = 'https://news.google.com/rss/search?q=' + encodeURIComponent(q) + '&hl=tr&gl=TR&ceid=TR:tr';
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'tr-TR,tr;q=0.9' },
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) return [];
  return parseRss(await r.text()).slice(0, 8);
}

async function wikiSearch(q) {
  const url =
    'https://tr.wikipedia.org/w/api.php?action=query&list=search&srsearch=' +
    encodeURIComponent(q) +
    '&format=json&srlimit=3';
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) return [];
  const d = await r.json();
  return (d.query?.search || []).map((s) => ({ title: s.title, desc: stripTags(s.snippet || '') }));
}

function shortDate(s) {
  if (!s) return '';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export async function search(q) {
  const news = NEWS_RE.test(q);
  const result = await cachedLookup('search:' + q, news ? 30000 : 60000, () => fetchSearch(q, news));
  return result || 'Web aramasında sonuç bulunamadı.';
}

async function fetchSearch(q, news) {
  const lines = [];

  const addGnews = async () => {
    let gn = [];
    try {
      gn = await gnewsSearch(q);
    } catch {}
    if (!gn.length) return;
    lines.push(`Güncel haber başlıkları (${q}):`);
    gn.slice(0, 6).forEach((r, i) => {
      const dt = shortDate(r.date);
      const src = r.source && !r.title.includes(r.source) ? ` (${r.source})` : '';
      lines.push(`${i + 1}) ${r.title}${src}${dt ? ' [' + dt + ']' : ''}`);
    });
  };

  if (news) {
    // Haber sorusunda dogrudan guncel basliklar gelir.
    await addGnews();
  } else {
    let bing = [];
    try {
      bing = await bingSearch(q);
    } catch {}
    if (bing.length) {
      lines.push(`Web sonuçları (${q}):`);
      bing.slice(0, 5).forEach((r, i) => lines.push(`${i + 1}) ${r.title}${r.desc ? ' - ' + r.desc.slice(0, 220) : ''}`));
    } else {
      await addGnews();
    }
  }

  if (!lines.length) {
    let wk = [];
    try {
      wk = await wikiSearch(q);
    } catch {}
    if (wk.length) {
      lines.push(`Wikipedia sonuçları (${q}):`);
      wk.forEach((r, i) => lines.push(`${i + 1}) ${r.title} - ${r.desc.slice(0, 200)}`));
    }
  }

  return lines.join('\n').slice(0, 1800);
}

export async function runWebTool(query) {
  const q = String(query || '').trim();
  if (!q) return 'Arama sorgusu boş.';
  if (isWeatherQuery(q)) {
    try {
      return await weather(q);
    } catch (e) {
      return 'Hava durumu alınamadı: ' + (e?.message || e);
    }
  }
  try {
    return await search(q);
  } catch (e) {
    return 'Web araması başarısız: ' + (e?.message || e);
  }
}
