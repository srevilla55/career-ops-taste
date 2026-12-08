import assert from 'node:assert/strict';
import test from 'node:test';
import eightfold from '../../providers/eightfold.mjs';

const entry = {
  name: 'NVIDIA fixture', provider: 'eightfold', eightfold_host: 'jobs.nvidia.com',
  careers_url: 'https://jobs.nvidia.com/careers', domain: 'nvidia.com',
  api: 'https://jobs.nvidia.com/api/pcsx/search?domain=nvidia.com',
};

test('explicit trusted PCSX API is also the detected endpoint', () => {
  const url = new URL(eightfold.detect(entry).url);
  assert.equal(url.origin, 'https://jobs.nvidia.com');
  assert.equal(url.pathname, '/api/pcsx/search');
  assert.equal(url.searchParams.get('domain'), 'nvidia.com');
});

test('explicit PCSX probe uses one request and normalizes the current public envelope', async () => {
  const calls = [];
  const jobs = await eightfold.fetch(entry, {
    maxPages: 1,
    sleep: async () => {},
    fetchJson: async (raw, options) => {
      const url = new URL(raw);
      calls.push(url.href);
      assert.equal(url.origin, 'https://jobs.nvidia.com');
      assert.equal(url.pathname, '/api/pcsx/search');
      assert.equal(options.redirect, 'error');
      return { data: { count: 1, positions: [{
        id: 123456789012, name: 'Fixture Software Engineer', location: 'Fixture City',
        displayJobId: 'JR0000001', postedTs: 1700000000,
      }] } };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].externalId, '123456789012');
  assert.equal(jobs[0].requisitionId, 'JR0000001');
  assert.equal(jobs[0].postedAt, 1700000000000);
  assert.equal(jobs.truncated, undefined);
});

test('untrusted PCSX api cannot select PCSX for a valid careers host', () => {
  const url = new URL(eightfold.detect({ ...entry, api: 'https://other.example/api/pcsx/search' }).url);
  assert.equal(url.origin, 'https://jobs.nvidia.com');
  assert.equal(url.pathname, '/api/apply/v2/jobs');
});

test('entries without an explicit PCSX path keep the v2 route', async () => {
  const legacy = { ...entry, api: undefined };
  assert.equal(new URL(eightfold.detect(legacy).url).pathname, '/api/apply/v2/jobs');
  const jobs = await eightfold.fetch(legacy, {
    maxPages: 1, fetchJson: async raw => {
      assert.equal(new URL(raw).pathname, '/api/apply/v2/jobs');
      return { positions: [], count: 0 };
    },
  });
  assert.equal(jobs.length, 0);
});
