/**
 * Post-build prerendering script using Playwright.
 * Spins up a local server, visits each service route,
 * and saves the rendered HTML as static files in dist/.
 * 
 * This ensures AI crawlers and search engines see actual content
 * instead of an empty <div id="services-root">.
 * 
 * Usage: node scripts/prerender.mjs
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { resolve, dirname, extname, join } from 'path';
import { fileURLToPath } from 'url';
import { readFile } from 'fs/promises';
import { createServer } from 'http';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(__dirname, '..', 'dist');

// Routes to prerender (these are rewritten to services.html by Vercel)
const ROUTES = [
  '/marine',
  '/hull-cleaning',
  '/hull-cleaning/cost',
  '/boat-detailing',
  '/sailing-lessons',
  '/sailing-lessons/faq',
  '/deliveries',
  '/terms',
  '/recurring-authorization',
];

const MIME = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

async function prerender() {
  let chromium;
  try {
    const pw = await import('playwright');
    chromium = pw.chromium;
  } catch (err) {
    console.error('❌ Playwright not available — cannot prerender.');
    console.error('   It is a build-critical dependency; crawlers must see real content.');
    console.error(`   ${err.message}`);
    process.exit(1);
  }

  const servicesHtml = readFileSync(resolve(DIST, 'services.html'), 'utf-8');

  const server = createServer(async (req, res) => {
    let url = req.url.split('?')[0];

    // Service routes → serve services.html
    const isServiceRoute = ROUTES.some(r => url === r || url.startsWith(r + '/'));
    if (isServiceRoute) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(servicesHtml);
      return;
    }

    // Static files
    let filePath = join(DIST, url === '/' ? 'index.html' : url);
    try {
      const content = await readFile(filePath);
      const ext = extname(filePath);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });

  const port = 4173 + Math.floor(Math.random() * 1000);
  await new Promise(r => server.listen(port, r));
  console.log(`🌐 Prerender server on http://localhost:${port}`);

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (err) {
    console.error(`❌ Failed to launch browser: ${err.message}`);
    console.error('   Ensure the Chromium binary is installed (npx playwright install chromium-headless-shell).');
    server.close();
    process.exit(1);
  }
  const context = await browser.newContext();
  // Analytics must never run while prerendering: src/analytics.js skips init
  // (and never loads posthog-js) when this flag is set. navigator.webdriver,
  // which Playwright sets, is a second guard.
  await context.addInitScript(() => { window.__BC_PRERENDER__ = true; });

  const failures = [];
  const analyticsRequests = [];
  const analyticsHost = (() => {
    try { return process.env.VITE_POSTHOG_HOST ? new URL(process.env.VITE_POSTHOG_HOST).host : ''; } catch { return ''; }
  })();
  // src/analytics.js posts to the same-origin /tide proxy by default, so a
  // request to /tide/ on any host counts as analytics too.
  context.on('request', (request) => {
    const url = request.url();
    let parsed = null;
    try { parsed = new URL(url); } catch { /* data: and similar */ }
    if (
      /posthog/i.test(url)
      || (parsed && parsed.pathname.startsWith('/tide/'))
      || (analyticsHost && parsed && parsed.host === analyticsHost)
    ) {
      analyticsRequests.push(url);
    }
  });

  for (const route of ROUTES) {
    const page = await context.newPage();
    const url = `http://localhost:${port}${route}`;
    console.log(`📄 Prerendering ${route}...`);

    try {
      await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
      // Wait for React content to appear
      await page.waitForSelector('nav', { timeout: 10000 }).catch(() => {});

      // services.html carries a <noscript> crawler fallback with its own <h1>;
      // the rendered page already has the real content, so drop the duplicate.
      const html = (await page.content()).replace(/<noscript>[\s\S]*?<\/noscript>/i, '');

      // Write to dist/[route]/index.html (for clean URLs)
      const outDir = resolve(DIST, route.slice(1));
      if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
      writeFileSync(resolve(outDir, 'index.html'), html);
      console.log(`   ✓ ${route} → ${route.slice(1)}/index.html`);
    } catch (err) {
      console.log(`   ✗ ${route}: ${err.message}`);
      failures.push(`${route} — render failed: ${err.message}`);
    }

    await page.close();
  }

  await browser.close();
  server.close();

  // Verify output: every route must have produced a file with a route-specific
  // <title>. The generic services.html title means React never rendered.
  const GENERIC_TITLE = 'Marine Services | Brian Cline';
  for (const route of ROUTES) {
    const file = resolve(DIST, route.slice(1), 'index.html');
    if (!existsSync(file)) {
      failures.push(`${route} — no output file at ${route.slice(1)}/index.html`);
      continue;
    }
    const html = readFileSync(file, 'utf-8');
    const canonicals = [...html.matchAll(/<link rel="canonical" href="([^"]*)"/gi)].map(m => m[1]);
    if (canonicals.length !== 1 || canonicals[0] !== `https://briancline.co${route}`) {
      failures.push(`${route} — canonical ${JSON.stringify(canonicals)} does not point at itself`);
    }
    // Bing Webmaster Tools flags meta descriptions over 160 characters.
    {
      const description = (html.match(/<meta name="description" content="([^"]*)"/i) || [])[1] || '';
      const length = description.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").length;
      if (!description || length > 160) {
        failures.push(`${route} — meta description is ${length} characters (limit 160)`);
      }
    }
    // Every JSON-LD block must parse; a broken block is silently ignored by search engines.
    for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)) {
      try { JSON.parse(m[1]); } catch (err) {
        failures.push(`${route} — JSON-LD block does not parse: ${err.message}`);
      }
    }
    if (/posthog/i.test(html)) {
      failures.push(`${route} — prerendered HTML references PostHog (analytics ran during prerender)`);
    }
    const match = html.match(/<title>([^<]*)<\/title>/i);
    const title = match ? match[1].trim() : '';
    if (!title) {
      failures.push(`${route} — missing or empty <title>`);
    } else if (title === GENERIC_TITLE) {
      failures.push(`${route} — generic <title> "${title}" (React did not render)`);
    }
  }

  if (analyticsRequests.length > 0) {
    failures.push(`analytics requests during prerender: ${[...new Set(analyticsRequests)].join(', ')}`);
  }

  if (failures.length > 0) {
    console.error(`❌ Prerender failed for ${failures.length} route(s):`);
    for (const f of failures) console.error(`   - ${f}`);
    process.exit(1);
  }

  console.log(`✅ Prerendered ${ROUTES.length} routes`);
}

prerender().catch(err => {
  console.error('❌ Prerender error:', err.message);
  process.exit(1);
});
