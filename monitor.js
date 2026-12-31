import { chromium } from 'playwright';

const DTEK_URL = 'https://www.dtek-dnem.com.ua/ua/shutdowns';
const USER_AGENT = (
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
);

const botApiUrl = String(process.env.BOT_API_URL || '').replace(/\/+$/, '');
const botSecret = String(process.env.BOT_SECRET || '').replace(/^\/+|\/+$/g, '');
const proxyUrl = String(process.env.PROXY_URL || '').trim();
const headful = process.env.HEADFUL === '1' || process.env.HEADFUL === 'true';
const streetDelayMs = Math.max(1000, parseInt(process.env.STREET_DELAY_MS || '2500', 10) || 2500);
const pageTimeoutMs = Math.max(15000, parseInt(process.env.PAGE_TIMEOUT_MS || '45000', 10) || 45000);

if (!botApiUrl || !botSecret) {
  throw new Error('BOT_API_URL and BOT_SECRET are required');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const buildProxy = (raw) => {
  if (!raw) return undefined;

  const u = new URL(raw);

  return {
    server: `${u.protocol}//${u.host}`,
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
  };
};

const applyStealth = () => {
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  Object.defineProperty(navigator, 'languages', { get: () => ['uk-UA', 'uk', 'en-US', 'en'] });
  Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
  Object.defineProperty(navigator, 'mimeTypes', { get: () => [1, 2] });
  Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
  Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });
  if (!window.chrome) window.chrome = { runtime: {} };

  try {
    const getParameter = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function (param) {
      if (param === 37445) return 'Intel Inc.';
      if (param === 37446) return 'Intel Iris OpenGL Engine';

      return getParameter.call(this, param);
    };
  } catch {
    // ignore
  }
};

const fetchTargets = async () => {
  const res = await fetch(`${botApiUrl}/${botSecret}/dtek-targets`, {
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) throw new Error(`Failed to fetch targets: HTTP ${res.status}`);

  const data = await res.json();
  const streets = Array.isArray(data?.streets) ? data.streets.filter(Boolean) : [];
  const city = data?.city || 'м. Кривий Ріг';

  return { city, streets };
};

const postStreetStatus = async (street, houses) => {
  const res = await fetch(`${botApiUrl}/${botSecret}/dtek-address-status`, {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      street,
      houses,
      checkedAt: new Date().toISOString(),
    }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');

    throw new Error(`POST status failed for ${street}: HTTP ${res.status} ${text.slice(0, 120)}`);
  }

  return res.json();
};

const fetchStreetHomes = async (page, city, street, updateFact) => (
  page.evaluate(async ({ cityName, streetName, factUpdate }) => {
    const csrf = document.querySelector('meta[name="csrf-token"]')?.content || '';
    const form = new URLSearchParams({
      method: 'getHomeNum',
      'data[0][name]': 'city',
      'data[0][value]': cityName,
      'data[1][name]': 'street',
      'data[1][value]': streetName,
    });

    if (factUpdate) {
      form.append('data[2][name]', 'updateFact');
      form.append('data[2][value]', factUpdate);
    }

    const r = await fetch('/ua/ajax', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
      },
      body: form.toString(),
    });

    const text = await r.text();

    return { status: r.status, text };
  }, { cityName: city, streetName: street, factUpdate: updateFact })
);

const main = async () => {
  const { city, streets } = await fetchTargets();

  if (streets.length === 0) {
    console.log('No active electricity streets to check.');
    return;
  }

  console.log(`Checking ${streets.length} street(s) in ${city}`);

  const browser = await chromium.launch({
    headless: !headful,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--start-maximized',
    ],
  });

  try {
    const context = await browser.newContext({
      locale: 'uk-UA',
      timezoneId: 'Europe/Kyiv',
      userAgent: USER_AGENT,
      viewport: { width: 1366, height: 768 },
      proxy: buildProxy(proxyUrl),
    });

    await context.addInitScript(applyStealth);

    const page = await context.newPage();
    await page.goto(DTEK_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    const deadline = Date.now() + pageTimeoutMs;
    let updateFact = '';
    let ready = false;

    while (Date.now() < deadline) {
      const html = await page.content().catch(() => '');

      if (!html.includes('DisconSchedule') && /_Incapsula_Resource\?[^"'>]*\bedet=15\b/.test(html)) {
        throw new Error('DTEK blocked this IP country (Incapsula error 15)');
      }

      const state = await page.evaluate(() => ({
        hasSchedule: typeof DisconSchedule !== 'undefined',
        hasCsrf: Boolean(document.querySelector('meta[name="csrf-token"]')?.content),
        updateFact: typeof DisconSchedule !== 'undefined' ? (DisconSchedule.fact?.update || '') : '',
      })).catch(() => null);

      if (state?.hasSchedule && state?.hasCsrf) {
        updateFact = state.updateFact;
        ready = true;
        break;
      }

      await sleep(1500);
    }

    if (!ready) throw new Error('Timed out waiting for DTEK page and CSRF token');

    console.log(`DTEK page ready (fact.update=${updateFact || 'unknown'})`);

    let okCount = 0;
    let failCount = 0;

    for (let i = 0; i < streets.length; i++) {
      const street = streets[i];

      if (i > 0) await sleep(streetDelayMs);

      let parsed = null;

      for (let attempt = 1; attempt <= 2; attempt++) {
        const res = await fetchStreetHomes(page, city, street, updateFact);

        if (res.status === 200 && res.text && !res.text.trim().startsWith('<')) {
          try {
            const json = JSON.parse(res.text);

            if (json?.data && typeof json.data === 'object') {
              parsed = json.data;
              break;
            }
          } catch {
            // retry below
          }
        }

        console.warn(`Attempt ${attempt} failed for "${street}": HTTP ${res.status}`);

        if (attempt < 2) await sleep(5000);
      }

      if (!parsed) {
        failCount += 1;
        continue;
      }

      const housesCount = Object.keys(parsed).length;
      const result = await postStreetStatus(street, parsed);

      okCount += 1;
      console.log(JSON.stringify({
        street,
        housesCount,
        alertsSent: result.alertsSent,
        updatedKeys: result.updatedKeys,
      }));
    }

    console.log(`Done: ok=${okCount}, failed=${failCount}`);

    if (okCount === 0 && failCount > 0) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close().catch(() => {});
  }
};

main().catch((err) => {
  console.error('Fatal:', err?.message || err);
  process.exitCode = 1;
});
