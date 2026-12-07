// Orchestration d'une collecte : identité (GLEIF, hebdomadaire), documents officiels (SEC),
// couverture médiatique (GDELT), X en option sous budget. Chaque source a son coupe-circuit :
// une limite de débit ou trois erreurs consécutives suspendent la source jusqu'à la prochaine exécution.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from './net.mjs';
import { gdeltArticles, gdeltVolume, gleifCandidates, secFilings, text } from './parse.mjs';
import { containsKey, resolveLEI, slugify } from './identity.mjs';
import { coverageSignal } from './signals.mjs';
import { loadState, mergeRecords, pruneState, writeAtomic } from './store.mjs';
import { atomFeed, buildView, bulletinHTML, bulletinMarkdown } from './render.mjs';
import { monthLedger, xAllowance, xConfig, xPosts, xSearchURL } from './x.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const INTEL_DIR = path.resolve(HERE, '..');
export const REPO_DIR = path.resolve(INTEL_DIR, '..');
export const PUBLIC_BASE = 'https://raw.githubusercontent.com/verityWt/actualites-milliards/intelligence-data/public/';
export const SITE_URL = 'https://actualites.fr/radar/';

const MINUTE = 60_000;
const DAY = 86_400_000;
const CORE_SOURCES = ['gdelt', 'sec', 'gleif'];

export const validSecUserAgent = ua =>
  typeof ua === 'string' && /^[^\r\n]{5,200}$/.test(ua) && /[^\s@]+@[^\s@]+\.[^\s@]+/.test(ua);

export async function loadBillionaires(file) {
  const index = {};
  for (const line of (await readFile(file, 'utf8')).trim().split('\n')) {
    const [rank, name, netWorth] = line.split('|');
    if (!name) continue;
    index[name] = {
      name: name.replace(/ & family$/, '').replace('Francoise', 'Françoise'),
      slug: slugify(name),
      rank: Number(rank),
      netWorthUsdBn: Number(netWorth),
      ranking: 'Forbes, World’s Billionaires 2026, données au 1er mars 2026',
      url: '/milliardaires/' + slugify(name) + '/',
    };
  }
  return index;
}

const newTally = () => ({ ok: 0, errors: 0, skipped: 0, streak: 0, open: false, lastError: null, disabled: false });

function markCompanyHealth(state, key, nowIso, error) {
  const entry = (state.sourceHealth[key] ||= {});
  entry.lastAttempt = nowIso;
  if (!error) {
    entry.lastSuccess = nowIso;
    entry.consecutiveErrors = 0;
    delete entry.lastError;
  } else {
    entry.consecutiveErrors = (entry.consecutiveErrors || 0) + 1;
    entry.lastError = error;
  }
}

export async function runCollection({
  stateDir,
  nowIso = new Date().toISOString(),
  env = process.env,
  client,
  log = () => {},
  portfolioFile = path.join(INTEL_DIR, 'portfolio.json'),
}) {
  const started = Date.now();
  const now = Date.parse(nowIso);
  const portfolio = JSON.parse(await readFile(portfolioFile, 'utf8'));
  const sources = JSON.parse(await readFile(path.join(INTEL_DIR, 'sources.json'), 'utf8')).sources;
  const billionaires = await loadBillionaires(path.join(REPO_DIR, 'data/forbes2026-top200.psv'));
  const stateFile = path.join(stateDir, 'state', 'records.json');
  const publicDir = path.join(stateDir, 'public');
  const state = await loadState(stateFile);
  const secUA = validSecUserAgent(env.SEC_USER_AGENT) ? env.SEC_USER_AGENT : null;
  client ||= createClient({
    userAgent: 'ActualitesFrIntelligence/1.0 (+https://actualites.fr/)',
    minIntervalMs: { 'api.gdeltproject.org': 6000, 'data.sec.gov': 250, 'api.gleif.org': 1100, 'api.x.com': 1100 },
  });

  const tally = { gdelt: newTally(), sec: newTally(), gleif: newTally(), x: newTally() };
  const added = { media: [], filings: [], social: [] };
  const issues = [];

  async function call(sourceId, task) {
    const t = tally[sourceId];
    if (t.open) { t.skipped++; return { skipped: true }; }
    try {
      const value = await task();
      t.ok++;
      t.streak = 0;
      return { value };
    } catch (error) {
      t.errors++;
      t.streak++;
      t.lastError = (error.code ? error.code + ': ' : '') + String(error.message || error).slice(0, 160);
      if (error.code === 'http_429' || error.code === 'http_403' || t.streak >= 3) t.open = true;
      return { error: t.lastError };
    }
  }

  for (const company of portfolio.companies) {
    const identity = (state.identities[company.id] ||= {});

    // 1. Identité juridique (GLEIF), rafraîchie chaque semaine.
    if (!identity.lei?.checkedAt || now - (Date.parse(identity.lei.checkedAt) || 0) > 7 * DAY) {
      const url = new URL('https://api.gleif.org/api/v1/lei-records');
      url.searchParams.set('filter[fulltext]', company.legalName);
      url.searchParams.set('filter[entity.legalAddress.country]', company.country);
      url.searchParams.set('page[size]', '20');
      const result = await call('gleif', async () =>
        gleifCandidates(await client.getJSON(url.href, { headers: { Accept: 'application/vnd.api+json' } })));
      if (result.value) {
        const resolved = resolveLEI(result.value, company);
        identity.lei = resolved.status === 'verified'
          ? { status: 'verified', lei: resolved.record.lei, legalName: resolved.record.legalName, country: resolved.record.country,
              registrationStatus: resolved.record.registrationStatus, url: resolved.record.url, checkedAt: nowIso }
          : { status: resolved.status, candidates: resolved.candidates, checkedAt: nowIso };
        if (resolved.status !== 'verified') issues.push(`GLEIF ${company.id}: ${resolved.status}`);
      } else if (result.error && !identity.lei) {
        identity.lei = { status: 'erreur', error: result.error };
      }
    }

    // 2. Documents officiels (SEC EDGAR), seulement avec un User-Agent identifié.
    if (company.cik) {
      if (!secUA) {
        tally.sec.disabled = true;
        identity.sec = { status: 'desactive', cik: company.cik, reason: 'SEC_USER_AGENT absent ou sans contact' };
      } else {
        const result = await call('sec', async () => {
          const body = await client.getJSON(`https://data.sec.gov/submissions/CIK${company.cik}.json`, { headers: { 'User-Agent': secUA } });
          if (!containsKey(company.secKey, body?.name)) return { mismatch: text(body?.name) };
          return { body, rows: secFilings(body, company.cik).map(row => ({ ...row, companies: [company.id] })) };
        });
        if (result.value?.mismatch !== undefined) {
          identity.sec = { status: 'discordance', cik: company.cik, name: result.value.mismatch, checkedAt: nowIso };
          issues.push(`SEC ${company.id}: nom déclaré « ${result.value.mismatch} » non conforme`);
        } else if (result.value) {
          const { body, rows } = result.value;
          added.filings.push(...mergeRecords(state.filings, rows, nowIso));
          identity.sec = {
            status: 'verified', cik: company.cik, name: text(body.name),
            tickers: (body.tickers || []).filter(t => typeof t === 'string').slice(0, 5),
            exchanges: (body.exchanges || []).filter(t => typeof t === 'string').slice(0, 5),
            url: 'https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=' + company.cik,
            checkedAt: nowIso,
          };
          markCompanyHealth(state, 'sec:' + company.id, nowIso);
        } else if (result.error) {
          markCompanyHealth(state, 'sec:' + company.id, nowIso, result.error);
        }
      }
    }

    // 3. Couverture médiatique : articles des dernières 24 h (métadonnées GDELT).
    const articlesURL = new URL('https://api.gdeltproject.org/api/v2/doc/doc');
    for (const [key, value] of Object.entries({ query: company.gdeltQuery, mode: 'artlist', format: 'json', maxrecords: '75', timespan: '24h', sort: 'datedesc' })) {
      articlesURL.searchParams.set(key, value);
    }
    const articles = await call('gdelt', async () => gdeltArticles(await client.getJSON(articlesURL.href), { companyId: company.id }));
    if (articles.value) {
      added.media.push(...mergeRecords(state.media, articles.value, nowIso));
      markCompanyHealth(state, 'gdelt:' + company.id, nowIso);
    } else if (articles.error) {
      markCompanyHealth(state, 'gdelt:' + company.id, nowIso, articles.error);
    }

    // 4. Volume sur 7 jours et signal de couverture.
    const volume = state.volumes[company.id];
    if (!volume?.checkedAt || now - Date.parse(volume.checkedAt) > 55 * MINUTE) {
      const volumeURL = new URL(articlesURL);
      volumeURL.searchParams.set('mode', 'timelinevolraw');
      volumeURL.searchParams.set('timespan', '7d');
      volumeURL.searchParams.delete('maxrecords');
      volumeURL.searchParams.delete('sort');
      const series = await call('gdelt', async () => gdeltVolume(await client.getJSON(volumeURL.href)));
      if (series.value) state.volumes[company.id] = { ...coverageSignal(series.value, now), checkedAt: nowIso };
    }
    log(`${company.id}: gdelt ${articles.value ? articles.value.length : 'erreur'}`);
  }

  // 5. X, optionnel : uniquement sur les entreprises en hausse ou pic, dans la limite du budget.
  const x = xConfig(env);
  if (!x.enabled) {
    tally.x.disabled = true;
  } else {
    const ledger = monthLedger(state, nowIso);
    const targets = portfolio.companies
      .filter(c => c.xQuery && ['pic', 'hausse'].includes(state.volumes[c.id]?.signal))
      .sort((a, b) => (state.volumes[b.id].ratio || 0) - (state.volumes[a.id].ratio || 0));
    for (const company of targets) {
      if (xAllowance(x, ledger) < 10) break;
      ledger.requests++;
      const result = await call('x', async () =>
        xPosts(await client.getJSON(xSearchURL(company.xQuery, 10), { headers: { Authorization: 'Bearer ' + x.token } }), { companyId: company.id }));
      if (result.value) {
        ledger.posts += result.value.length;
        ledger.estimatedSpendUsd = Math.round(ledger.posts * x.pricePerPostUsd * 10000) / 10000;
        added.social.push(...mergeRecords(state.social, result.value, nowIso));
      }
    }
  }

  pruneState(state, now);

  const anyOk = CORE_SOURCES.some(id => tally[id].ok > 0);
  const sourcesSummary = {};
  for (const [id, t] of Object.entries(tally)) {
    const previous = state.sourceHealth[id] || {};
    const status = t.disabled && t.ok === 0 && t.errors === 0 ? 'desactive'
      : t.errors === 0 && t.ok > 0 ? 'ok'
      : t.ok > 0 ? 'partiel'
      : t.errors > 0 ? 'erreur' : 'inactif';
    state.sourceHealth[id] = {
      status, ok: t.ok, errors: t.errors, skipped: t.skipped, lastError: t.lastError,
      lastAttempt: nowIso, lastSuccess: t.ok > 0 ? nowIso : previous.lastSuccess || null,
    };
    sourcesSummary[id] = { status, ok: t.ok, errors: t.errors, skipped: t.skipped };
  }
  const summary = {
    at: nowIso,
    ok: anyOk,
    durationMs: Date.now() - started,
    requests: client.stats?.requests ?? null,
    bytes: client.stats?.bytes ?? null,
    sources: sourcesSummary,
    added: { media: added.media.length, filings: added.filings.length, social: added.social.length },
    issues: issues.slice(0, 20),
  };
  state.runs.push(summary);

  await writeAtomic(stateFile, JSON.stringify(state));
  const aggregateHealth = Object.fromEntries(Object.keys(tally).map(id => [id, state.sourceHealth[id]]));
  await writeAtomic(path.join(publicDir, 'status.json'), {
    lastAttempt: nowIso, ok: anyOk, sources: aggregateHealth, xLedger: state.xLedger || null, recentRuns: state.runs.slice(-24),
  });
  if (anyOk) {
    const view = buildView({ state, portfolio, billionaires, sources, nowIso, run: summary });
    view.sourceHealth = aggregateHealth;
    await writeAtomic(path.join(publicDir, 'latest.json'), JSON.stringify(view));
    await writeAtomic(path.join(publicDir, 'bulletin.html'), bulletinHTML(view));
    await writeAtomic(path.join(publicDir, 'bulletin.md'), bulletinMarkdown(view));
    await writeAtomic(path.join(publicDir, 'alertes.xml'), atomFeed(view, { selfUrl: PUBLIC_BASE + 'alertes.xml', siteUrl: SITE_URL }));
  }
  return { summary, anyOk };
}
