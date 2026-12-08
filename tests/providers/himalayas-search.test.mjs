import assert from 'node:assert/strict';
import test from 'node:test';
import himalayas, { parseHimalayasResponse } from '../../providers/himalayas.mjs';

const entry = { name: 'Himalayas fixture', provider: 'himalayas' };
const job = (id, extra = {}) => ({
  title: `Engineer ${id}`,
  guid: `https://himalayas.app/companies/fixture/jobs/${id}`,
  applicationLink: `https://himalayas.app/companies/fixture/jobs/${id}`,
  ...extra,
});

test('keyword pages rotate fairly, keep short pages, and finish only on raw empty pages', async () => {
  const calls = [], delays = [];
  const jobs = await himalayas.fetch({ ...entry, keywords: ['backend', 'AI'] }, {
    sleep: async ms => delays.push(ms),
    fetchJson: async (raw, options) => {
      const url = new URL(raw);
      assert.equal(url.origin, 'https://himalayas.app');
      assert.equal(url.pathname, '/jobs/api/search');
      assert.equal(url.searchParams.get('sort'), 'recent');
      assert.equal(url.searchParams.has('country'), false);
      assert.equal(options.redirect, 'error');
      const q = url.searchParams.get('q'), page = Number(url.searchParams.get('page'));
      calls.push([q, page]);
      return { jobs: page < 3 ? [job(`${q}-${page}`)] : [], totalCount: 1 };
    },
  });
  assert.deepEqual(calls, [['backend', 1], ['AI', 1], ['backend', 2], ['AI', 2], ['backend', 3], ['AI', 3]]);
  assert.deepEqual(delays, Array(5).fill(1100));
  assert.equal(jobs.length, 4);
  assert.equal(jobs.truncated, undefined);
  assert.deepEqual(jobs.queryScope, { config: 'keywords', queries: ['backend', 'AI'] });
});

test('guid deduplicates results between pages and keyword searches', async () => {
  const jobs = await himalayas.fetch({ ...entry, keywords: ['backend', 'AI'] }, {
    sleep: async () => {},
    fetchJson: async raw => {
      const u = new URL(raw), page = Number(u.searchParams.get('page'));
      return { jobs: page === 1 ? [job('same', { applicationLink: `https://employer.example/apply?query=${u.searchParams.get('q')}` })] : [] };
    },
  });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].externalId, job('same').guid);
});

test('descriptions, source links and update timestamps survive without fabricated publication dates', () => {
  const applicationLink = 'https://employer.example/jobs/123?utm_source=himalayas&token=a%2Fb';
  const [parsed] = parseHimalayasResponse({ jobs: [job('metadata', {
    applicationLink, description: '<h2>Backend role</h2><p>Python &amp; SQL</p><script>bad()</script>',
    pubDate: 1782538666,
  })] });
  assert.equal(parsed.url, applicationLink);
  assert.equal(parsed.sourceUrl, job('metadata').guid);
  assert.equal(parsed.updatedAt, 1782538666000);
  assert.equal(parsed.postedAt, undefined);
  assert.equal(parsed.description, 'Backend role Python & SQL');
});

test('a later malformed page preserves already validated jobs as incomplete', async () => {
  let calls = 0;
  const jobs = await himalayas.fetch(entry, {
    sleep: async () => {},
    fetchJson: async () => ++calls === 1 ? { jobs: [job('saved')], nextCursor: 'next' } : { error: 'broken' },
  });
  assert.equal(jobs.length, 1);
  assert.equal(jobs.truncated.reason, 'invalid-response');
});

test('a repeated keyword page retains unique jobs and declares the gap', async () => {
  let calls = 0;
  const jobs = await himalayas.fetch({ ...entry, keywords: ['backend'] }, {
    sleep: async () => {}, fetchJson: async () => { calls++; return { jobs: [job('repeated')] }; },
  });
  assert.equal(calls, 2);
  assert.equal(jobs.length, 1);
  assert.equal(jobs.truncated.reason, 'repeated-page');
});

test('query page caps preserve every query first page and mark incomplete coverage', async () => {
  const calls = [];
  const jobs = await himalayas.fetch({ ...entry, keywords: ['backend', 'AI'], max_pages: 1 }, {
    sleep: async () => {}, fetchJson: async raw => {
      const u = new URL(raw); calls.push(u.searchParams.get('q'));
      return { jobs: [job(u.searchParams.get('q'))] };
    },
  });
  assert.deepEqual(calls, ['backend', 'AI']);
  assert.equal(jobs.length, 2);
  assert.equal(jobs.truncated.reason, 'page-cap');
});

test('probe allowance is total across the keyword matrix and never retries', async () => {
  let calls = 0;
  const jobs = await himalayas.fetch({ ...entry, keywords: ['backend', 'AI'] }, {
    maxPages: 1, fetchJson: async () => { calls++; return { jobs: [job('probe')] }; },
  });
  assert.equal(calls, 1);
  assert.equal(jobs.truncated, undefined);
  assert.deepEqual(jobs.queryScope, { config: 'keywords', queries: ['backend'] });
  const error = new Error('probe failure');
  await assert.rejects(himalayas.fetch({ ...entry, keywords: ['backend'] }, {
    maxPages: 1, fetchJson: async () => { throw error; },
  }), actual => actual === error);
});

test('first-page malformed data still fails rather than looking like an empty board', async () => {
  await assert.rejects(himalayas.fetch(entry, { fetchJson: async () => ({ error: 'broken' }) }), /unexpected API response/);
});

test('later rate limiting retains jobs and query scope as partial coverage', async () => {
  let calls = 0;
  const error = Object.assign(new Error('rate limited'), { status: 429 });
  const jobs = await himalayas.fetch({ ...entry, keywords: ['backend', 'AI'] }, {
    sleep: async () => {},
    fetchJson: async () => {
      if (++calls === 1) return { jobs: [job('saved')] };
      throw error;
    },
  });
  assert.equal(jobs.length, 1);
  assert.equal(jobs.truncated.reason, 'rate-limited');
  assert.deepEqual(jobs.queryScope, { config: 'keywords', queries: ['backend', 'AI'] });
});

test('query scope lists only keywords attempted before a rate limit', async () => {
  const requested = [];
  const error = Object.assign(new Error('rate limited'), { status: 429 });
  const jobs = await himalayas.fetch({ ...entry, keywords: ['backend', 'AI', 'Python'] }, {
    sleep: async () => {},
    fetchJson: async raw => {
      const keyword = new URL(raw).searchParams.get('q');
      requested.push(keyword);
      if (keyword === 'backend') return { jobs: [job('saved')] };
      throw error;
    },
  });
  assert.deepEqual([...new Set(requested)], ['backend', 'AI']);
  assert.equal(jobs.length, 1);
  assert.equal(jobs.truncated.reason, 'rate-limited');
  assert.deepEqual(jobs.queryScope, { config: 'keywords', queries: ['backend', 'AI'] });
});

test('each keyword has a ten-page default and an absolute fifty-page ceiling', async () => {
  for (const [max_pages, pages] of [[undefined, 10], [1000, 50]]) {
    let calls = 0;
    const jobs = await himalayas.fetch({ ...entry, keywords: ['backend', 'AI'], max_pages }, {
      sleep: async () => {},
      fetchJson: async raw => {
        const url = new URL(raw);
        calls++;
        return { jobs: [job(`${url.searchParams.get('q')}-${url.searchParams.get('page')}`)] };
      },
    });
    assert.equal(calls, pages * 2);
    assert.equal(jobs.length, pages * 2);
    assert.equal(jobs.truncated.reason, 'page-cap');
  }
});

test('keyword configuration fails before HTTP for malformed values', async () => {
  for (const keywords of [null, 'backend', ['backend', ''], [42]]) {
    await assert.rejects(himalayas.fetch({ ...entry, keywords }, {
      fetchJson: async () => assert.fail('invalid keywords must not start a request'),
    }), /keywords must be a list/);
  }
});
