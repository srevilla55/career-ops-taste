// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Himalayas provider — optional worldwide keyword search, or the legacy cursor
// feed when no keywords are configured. Local title/location filters still apply.
//
// Wire in via a `job_boards:` entry with `provider: himalayas`.

import { fetchJsonWithRetry, sleep } from './_http.mjs';
import { normalizeEmploymentType } from './_employment-type.mjs';
import { htmlToText } from './_html-to-text.mjs';
import { markKeywordScope, markTruncated } from '../lib/board-truncation.mjs';

const FEED_URL = 'https://himalayas.app/jobs/api?limit=20';
const SEARCH_URL = 'https://himalayas.app/jobs/api/search';
const TRUSTED_HOST = 'himalayas.app';
const DEFAULT_MAX_PAGES = 10;
const MAX_PAGES_CAP = 50;
const INTER_PAGE_DELAY_MS = 1100;

/** @param {string} url */
function assertHimalayasUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`himalayas: invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'https:') throw new Error(`himalayas: URL must use HTTPS: ${url}`);
  if (parsed.hostname !== TRUSTED_HOST) {
    throw new Error(`himalayas: untrusted hostname "${parsed.hostname}" - must be ${TRUSTED_HOST}`);
  }
  return url;
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanHimalayasUrl(value) {
  const raw = cleanText(value);
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    const trusted = host === TRUSTED_HOST || host.endsWith(`.${TRUSTED_HOST}`);
    return parsed.protocol === 'https:' && trusted ? parsed.href : '';
  } catch {
    return '';
  }
}

function cleanApplicationUrl(value) {
  const raw = cleanText(value);
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password ? raw : '';
  } catch {
    return '';
  }
}

function locationText(value) {
  if (!Array.isArray(value)) return '';
  // Explicit [] means no country restriction; timezone restrictions are separate.
  if (value.length === 0) return 'Remote (worldwide)';
  return value
    .filter(v => typeof v === 'string' && v.trim())
    .map(v => v.trim())
    .join(', ');
}

// Himalayas pubDate is currently epoch seconds. Accept milliseconds and
// parseable date strings too so the parser survives small API shape changes.
function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
}

/** @type {Provider} */
export default {
  id: 'himalayas',

  detect(entry) {
    return entry?.provider === 'himalayas' ? { url: FEED_URL } : null;
  },

  /**
   * Fetches and normalizes postings from the Himalayas public APIs.
   * @param {{ provider?: string, name?: string, max_pages?: number, keywords?: string[] }} entry - The job_boards entry being processed.
   * @param {import('./_types.js').Context} ctx - HTTP context.
   * @returns {Promise<Array<{title: string, url: string, company: string, location: string, updatedAt?: number}>>}
   */
  async fetch(entry, ctx) {
    const maxPages = Number.isInteger(entry.max_pages) && entry.max_pages > 0
      ? Math.min(entry.max_pages, MAX_PAGES_CAP) : DEFAULT_MAX_PAGES;
    const probeCap = Number.isInteger(ctx.maxPages) && ctx.maxPages > 0 ? ctx.maxPages : Infinity;
    if (entry.keywords !== undefined && (!Array.isArray(entry.keywords)
        || entry.keywords.some(keyword => typeof keyword !== 'string' || !keyword.trim()))) {
      throw new Error('himalayas: keywords must be a list of non-empty search strings');
    }
    const keywords = [...new Set((entry.keywords || []).map(keyword => keyword.trim()))];
    const walks = (keywords.length ? keywords : [null]).map(keyword => ({
      keyword, page: 1, cursor: null, cursors: new Set(), pages: new Set(),
    }));
    const jobs = [];
    const seen = new Set();
    const attempted = [];
    const scoped = () => markKeywordScope(jobs, 'keywords', attempted);
    const partial = reason => markTruncated(scoped(), reason, { fetched: jobs.length });
    let requests = 0;
    let capped = false;
    // Search paging ends on an empty raw page, never a short page or estimated total.
    // https://himalayas.app/api — rotate queries so a broad term cannot starve the rest.
    while (walks.length && requests < probeCap) {
      const walk = walks.shift();
      if (requests > 0) await sleep(INTER_PAGE_DELAY_MS, ctx);
      const url = new URL(walk.keyword === null ? FEED_URL : SEARCH_URL);
      if (walk.keyword !== null) {
        if (!attempted.includes(walk.keyword)) attempted.push(walk.keyword);
        url.searchParams.set('q', walk.keyword);
        url.searchParams.set('sort', 'recent');
        url.searchParams.set('page', String(walk.page));
      } else if (walk.cursor !== null) url.searchParams.set('cursor', walk.cursor);
      requests++;
      let json;
      try {
        json = await fetchJsonWithRetry(ctx, assertHimalayasUrl(url.href), { redirect: 'error' },
          probeCap === Infinity ? {} : { retries: 0 });
      } catch (error) {
        if (!jobs.length) throw error;
        return partial(error.status === 429 ? 'rate-limited' : 'fetch-error');
      }
      if (!json || !Array.isArray(json.jobs)) {
        if (jobs.length) return partial('invalid-response');
        throw new Error(`himalayas: unexpected API response - expected { jobs: [...] }, got keys: [${json ? Object.keys(json).join(', ') : 'null'}]`);
      }
      const parsed = parseHimalayasResponse(json);
      const fingerprint = parsed.map(job => job.externalId || job.url).sort().join('\n');
      if (fingerprint && walk.pages.has(fingerprint)) return partial('repeated-page');
      if (fingerprint) walk.pages.add(fingerprint);
      for (const job of parsed) {
        const key = job.externalId || job.url;
        if (!seen.has(key)) { seen.add(key); jobs.push(job); }
      }
      if (walk.keyword === null) {
        const cursor = json.nextCursor;
        if (cursor === undefined || cursor === null || cursor === '') continue;
        if (typeof cursor !== 'string') {
          if (jobs.length) return partial('invalid-response');
          throw new Error('himalayas: nextCursor must be a string');
        }
        if (walk.cursors.has(cursor)) return partial('repeated-cursor');
        walk.cursors.add(cursor);
        walk.cursor = cursor;
      } else if (json.jobs.length === 0) continue;
      if (walk.page >= maxPages) capped = true;
      else { walk.page++; walks.push(walk); }
    }
    if (capped && probeCap === Infinity) {
      console.error(`⚠️  himalayas: ${entry.name || 'Himalayas'} truncated at max_pages=${maxPages} (${jobs.length} jobs)`);
      return partial('page-cap');
    }
    return scoped();
  },
};

/**
 * Parse Himalayas' public jobs API response. Exported for unit tests.
 *
 * Shape: `{ jobs: [...] }`, where each job currently carries `title`,
 * `companyName`, `locationRestrictions`, `applicationLink`, `guid`,
 * `pubDate`, `companySlug` and `employmentType`. `applicationLink` is
 * preferred over `guid`; HTTPS application URLs may point to employer hosts.
 * A trusted `guid` provides source provenance and deduplication identity.
 * `pubDate` is the last-update time, not the original publication time.
 * `employmentType` is normalized (_employment-type.mjs) and set
 * only when it names a known type.
 *
 * @param {unknown} json - raw parsed API response
 * @returns {Array<{title: string, url: string, company: string, location: string, description: string, updatedAt?: number, externalId?: string, sourceUrl?: string, employmentType?: string}>}
 */
export function parseHimalayasResponse(json) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.jobs)) return [];

  const jobs = [];
  for (const item of json.jobs) {
    if (!item || typeof item !== 'object') continue;

    const title = cleanText(item.title);
    if (!title) continue;

    const sourceUrl = cleanHimalayasUrl(item.guid);
    const url = cleanApplicationUrl(item.applicationLink) || sourceUrl;
    if (!url) continue;

    /** @type {{title: string, url: string, company: string, location: string, description: string, updatedAt?: number, externalId?: string, sourceUrl?: string, employmentType?: import('./_employment-type.mjs').EmploymentType}} */
    const job = {
      title,
      url,
      company: cleanText(item.companyName),
      location: locationText(item.locationRestrictions),
      description: htmlToText(item.description, { cap: Infinity }),
      // The API defines pubDate as last updated, not original publication.
      updatedAt: toEpochMs(item.pubDate),
    };
    if (sourceUrl) { job.externalId = sourceUrl; job.sourceUrl = sourceUrl; }
    // "Full Time" | "Part Time" | "Contractor" | "Temporary" | "Intern" |
    // "Volunteer" | "Other", per the API docs. The last two name no type
    // _employment-type.mjs knows, so they leave the field off.
    const employmentType = normalizeEmploymentType(item.employmentType);
    if (employmentType) job.employmentType = employmentType;
    jobs.push(job);
  }

  return jobs;
}
