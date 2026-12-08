import assert from 'node:assert/strict';
import test from 'node:test';
import workday, { pageIsPastWindow } from '../providers/workday.mjs';
import { fetchJdViaKnownApi } from '../browser-extract.mjs';
import { DEFAULT_MAX_BODY_BYTES } from '../providers/_http.mjs';

const DAY = 86_400_000;
const floor = Date.now() - 7 * DAY;
const stale = floor - 30 * DAY;
const fresh = floor + DAY;

test('Workday early stop requires every eligible row on the page to be stale', () => {
  assert.equal(pageIsPastWindow([{ postedAt: stale }], floor, true), true);
  assert.equal(pageIsPastWindow([{ postedAt: stale }, { postedAt: fresh }], floor, true), false);
  for (const postedAt of [undefined, null, NaN, Infinity]) {
    assert.equal(pageIsPastWindow([{ postedAt: stale }, { postedAt }], floor, true), false);
  }
  assert.equal(pageIsPastWindow([{ postedAt: stale }, {}], floor, false), true);
  assert.equal(pageIsPastWindow([{}, {}], floor, false), false);
  assert.equal(pageIsPastWindow([{ postedAt: stale }], null, true), false);
});

for (const mixedPage of [0, 1]) {
  test(`Workday fetch continues after stale and undated rows on page ${mixedPage + 1}`, async () => {
    const offsets = [];
    const jobs = await workday.fetch({
      name: 'Fixture', careers_url: 'https://fixture.wd5.myworkdayjobs.com/External', max_pages: 3,
    }, {
      transport: 'http', sinceMs: floor, includeUndated: true, sleep: async () => {},
      fetchText: async () => { throw new Error('unexpected HTML request'); },
      fetchJson: async (_url, options) => {
        const { offset } = JSON.parse(options.body);
        offsets.push(offset);
        const page = offset / 20;
        return { total: 60, jobPostings: Array.from({ length: 20 }, (_, i) => ({
          title: `Job ${offset + i}`, externalPath: `/job/Berlin/Job_${offset + i}`,
          ...(page === mixedPage
            ? (i ? {} : { postedOn: 'Posted 29 Days Ago' })
            : { postedOn: 'Posted Today' }),
        })) };
      },
    });
    assert.deepEqual(offsets, [0, 20, 40]);
    assert.equal(jobs.length, 60);
  });
}

const postingUrl = 'https://acme.wd3.myworkdayjobs.com/en-US/External/job/Berlin/QA-Engineer_R0419758-1';
const payload = { jobPostingInfo: {
  title: 'QA Engineer', jobReqId: 'R0419758',
  jobDescription: '<p>Build reliable tests for the engineering team.</p>',
} };

test('Workday JD requests use the guarded shared transport and preserve the posting', async (t) => {
  const requests = [];
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return Response.json(payload);
  };
  const jd = await fetchJdViaKnownApi(postingUrl);
  assert.equal(jd?.url, postingUrl);
  assert.equal(jd?.title, 'QA Engineer');
  assert.match(jd?.text ?? '', /Build reliable tests/);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /\/wday\/cxs\/acme\/External\/job\/Berlin\/QA-Engineer_R0419758-1$/);
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(new Headers(requests[0].options.headers).get('accept-encoding'), 'gzip, deflate, br');
  assert.ok(requests[0].options.signal instanceof AbortSignal);
});

test('Workday JD requests reject an oversized response and allow browser fallback', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => Response.json(payload, {
    headers: { 'content-length': String(DEFAULT_MAX_BODY_BYTES + 1) },
  });
  assert.equal(await fetchJdViaKnownApi(postingUrl), null);
});
