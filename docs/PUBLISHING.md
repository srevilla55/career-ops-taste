# Publishing the Taste starter

Keep source publication separate from a candidate's working checkout.
The starter's Git history must never contain their profile, CV, job-search
history, emails, reports, credentials, or application documents.

## Update source

1. Start from this repository's clean history and inspect the checkout status.
2. Import an explicit upstream release's system files and review local source
   improvements. Preserve the MIT license and upstream attribution.
3. Keep neutral onboarding templates. Search roles, locations, country and
   priority rules belong in ignored `local/search.json`, not source constants.
4. Exclude the complete user layer in `DATA_CONTRACT.md`, runtime/cache files,
   canary artifacts and local credentials. Do not copy a working `.git` folder,
   merge personal history, or rely on a broad `git add` in the personal checkout.
5. Review both staged content and every reachable commit. Check for names,
   contact details, local machine paths, candidate facts and real credentials.
   Removing a file in a later commit does not remove its history.
6. Run the relevant core, web and local integration checks and
   `npm run privacy:check`. Commit only the reviewed source tree, then push to
   this fork's remote. Never force-push as a substitute for history review.

`scripts/check-publication.mjs --history` rejects private paths in the index
and reachable commits using the updater's user-layer boundary plus local
integration state. Only exact system-owned scaffolds are exempt. A file named
`README.md` under an arbitrary private directory is still private.
This path check does not replace content/secret review.

## Baseline and retained improvements

This update uses [Career-Ops 1.41.0 / web 0.19.0 at
22a615dd3907d924bbb2995dbe76f64056a73f2e](https://github.com/career-ops-hq/career-ops/tree/22a615dd3907d924bbb2995dbe76f64056a73f2e)
and [JobSpy 1.5.0](https://github.com/speedyapply/JobSpy/releases/tag/v1.5.0).
The web dependency pin includes Next.js 16.4.6.

Retained improvements include strict ATS host parsing, Workday result-cap and
pagination coverage reporting, paced cards-only LinkedIn discovery, resumable
checkpoints, conservative JD repair, authenticated Gmail-alert ingestion,
backend-owned dashboard report/PDF persistence, and one-page A4 safeguards.
Candidate-specific searches and historical one-off diagnostics are excluded.

The scraper update adds paced Himalayas keyword pagination, explicit trusted
Eightfold PCSX endpoints, safer Workday date handling, and durable JobSpy ingest.
Optional Glassdoor searches use private location mappings, paced requests and
stop rules for HTTP 401, 403 and 429. Unsupported queries, pagination caps and
rate limits preserve partial results without advancing the full-success cutoff.
These changes do not guarantee complete coverage or remove LinkedIn throttling.

Scrapling was not added. The bounded comparison for this update found no extra
valid pages and did not meet the threshold of a repeatable 20% latency improvement.
Private benchmark inputs, scan receipts and candidate search outcomes stay out
of this repository.

Run checks against the final publication tree. Passing checks in a personal
working checkout do not verify the imported source or the fork's configuration.

## Automation

Read-only tests, dependency/security checks and the publication privacy guard
run in the fork. Upstream release publishing, community bots and other
non-validation workflows are restricted by job conditions to the upstream
repository. A source push does not publish an npm package or submit anything
on a candidate's behalf.

AI-assisted user workflows still require a locally authenticated CLI and
the candidate's authorization. Gmail requires their own OAuth client and
browser consent; `.env` is never included in a publication.

The tracked `config/local-paths.txt` declares shared fork-owned source using the
updater's supported mechanism. It contains relative source paths only, never
candidate files or machine-specific paths. Keep those declarations intact.
