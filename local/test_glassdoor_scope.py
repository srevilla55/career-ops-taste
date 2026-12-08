#!/usr/bin/env python3
"""Offline regression for configured Glassdoor discovery and honest JD scope."""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import pandas as pd
import jobspy_fetch as fetch


class GlassdoorScopeTest(unittest.TestCase):
    def run_matrix(self, frames=None, limit=None):
        full = {'job_url': 'https://example.test/jobs/full', 'title': 'Backend Engineer',
                'description': 'Build and maintain reliable services. ' * 20}
        short = {'job_url': 'https://example.test/jobs/metadata', 'title': 'Security Engineer',
                 'description': 'Location metadata only.'}
        with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as stack:
            path = Path(tmp) / 'health.json'
            config = {'sites': ['glassdoor'], 'hours_old': 96, 'country_indeed': 'usa',
                      'roles': ['Fixture Engineer', 'Fixture Analyst'],
                      'locations': [{'query': 'City query', 'results': 40},
                                    {'query': 'Country query', 'results': 25},
                                    {'query': 'Worldwide', 'results': 10}],
                      'location_aliases': {'City query': 'Test City', 'Country query': 'Test Country',
                                           'Worldwide': None}}
            stack.enter_context(patch.object(fetch, 'load_search_config', return_value=config))
            stack.enter_context(patch.object(fetch, 'HEALTH_FILE', path))
            stack.enter_context(patch.object(fetch, 'QUERY_ERRORS', {}))
            stack.enter_context(patch.object(fetch, 'QUERY_WARNINGS', {}))
            stack.enter_context(patch.object(fetch.linkedin_requests, 'load_saved_details'))
            delay = stack.enter_context(patch.object(fetch.time, 'sleep'))
            scrape = stack.enter_context(patch.object(fetch, 'scrape_jobs', **(
                {'side_effect': frames} if frames else {'return_value': pd.DataFrame([full, short])})))
            argv = ['jobspy_fetch.py', '--sites', 'glassdoor', '--hours', '96', '--quiet']
            if limit:
                argv += ['--limit', str(limit)]
            stack.enter_context(patch.object(sys, 'argv', argv))
            output = stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
            with self.assertRaises(SystemExit) as result:
                fetch.main()
            self.assertEqual(result.exception.code, 0)
            self.sleeps = delay.call_args_list
            return json.loads(path.read_text())['glassdoor'], scrape.call_args_list, json.loads(output.getvalue())

    def test_example_defaults_require_explicit_glassdoor_selection(self):
        example = json.loads((Path(__file__).parent / 'search.example.json').read_text())
        self.assertEqual(example['sites'], ['indeed', 'linkedin'])

    def test_full_supported_matrix_is_complete_without_claiming_excluded_location(self):
        health, calls, rows = self.run_matrix()
        self.assertEqual(len(calls), 4)
        self.assertEqual([c.kwargs['location'] for c in calls], ['Test City'] * 2 + ['Test Country'] * 2)
        self.assertEqual([c.kwargs['results_wanted'] for c in calls], [40] * 2 + [25] * 2)
        self.assertTrue(all(c.kwargs['hours_old'] == 96 and c.kwargs['fetch_description'] for c in calls))
        self.assertEqual(len(rows), 8)
        self.assertEqual([call.args[0] for call in self.sleeps], [5] * 4)
        self.assertEqual(health['status'], 'healthy')
        self.assertTrue(health['coverage_complete'])
        self.assertFalse(health['configured_coverage_complete'])
        self.assertTrue(health['query_scoped'])
        self.assertEqual(health['coverage_scope'], {'locations': ['Test City', 'Test Country']})
        self.assertEqual(health['searches_configured'], 6)
        self.assertEqual(health['searches_supported'], 4)
        self.assertEqual(health['searches_attempted'], 4)
        self.assertEqual(health['searches_unsupported'], 2)
        self.assertEqual([q['role'] for q in health['unsupported_queries']], fetch.ROLES)
        self.assertTrue(all(q['location'] == 'Worldwide' for q in health['unsupported_queries']))
        self.assertEqual(health['full_jd_rows'], 4)
        self.assertEqual(health['jds_needing_repair'], [{
            'job_url': 'https://example.test/jobs/metadata',
            'description_chars': 23,
            'reason': 'Short or missing JD; liveness unconfirmed; repair needed',
        }])

    def test_query_errors_still_degrade_supported_coverage(self):
        failed = pd.DataFrame()
        failed.attrs['errors'] = {'glassdoor': 'response status code 403'}
        healthy = pd.DataFrame([{'job_url': 'https://example.test/jobs/1', 'title': 'Engineer',
                                 'description': 'Job requirements. ' * 30}])
        health, calls, rows = self.run_matrix([failed] + [healthy] * 3)
        self.assertEqual(len(calls), 4)
        self.assertFalse(health['coverage_complete'])
        self.assertEqual(health['status'], 'degraded')
        self.assertEqual(health['queries_failed'], 1)
        self.assertEqual(health['searches_unsupported'], 2)
        self.assertEqual(len(rows), 3)

    def test_probe_reports_only_its_actual_scope(self):
        health, calls, _ = self.run_matrix(limit=1)
        self.assertEqual(len(calls), 1)
        self.assertEqual(health['coverage_scope'], {'locations': ['Test City']})
        self.assertEqual(health['searches_configured'], 1)
        self.assertEqual(health['searches_supported'], 1)
        self.assertEqual(health['searches_unsupported'], 0)
        self.assertTrue(health['configured_coverage_complete'])

    def test_request_pacing_stops_the_session_after_a_block(self):
        session = Mock()
        request = Mock(side_effect=[Mock(status_code=200), Mock(status_code=429)])
        session.request = request
        with patch.object(fetch, 'GLASSDOOR_SESSION_FACTORY', return_value=session, create=True) as factory, \
                patch.object(fetch, 'GLASSDOOR_BLOCKED', None, create=True), \
                patch.object(fetch.time, 'sleep', create=True) as delay:
            gated = fetch.paced_glassdoor_session('tls', 'input', 'headers')
            self.assertEqual(gated.request('GET', 'https://example.test/a').status_code, 200)
            self.assertEqual(gated.request('POST', 'https://example.test/b').status_code, 429)
            with self.assertRaises(RuntimeError):
                gated.request('GET', 'https://example.test/c')
            self.assertEqual(request.call_count, 2)
            self.assertEqual([call.args[0] for call in delay.call_args_list], [2, 2])
            self.assertEqual(factory.call_args.args, ('tls', 'input', 'headers'))
            self.assertEqual(session.retry.count, 0)

    def test_block_defers_remaining_supported_queries(self):
        frame = pd.DataFrame([{'job_url': 'https://example.test/1', 'description': 'Full JD. ' * 60}])
        def blocked_query(**kwargs):
            fetch.GLASSDOOR_BLOCKED = 403
            frame.attrs['errors'] = {'glassdoor': 'response status code 403'}
            return frame
        health, calls, rows = self.run_matrix(blocked_query)
        self.assertEqual(len(calls), 1)
        self.assertEqual(len(rows), 1)
        self.assertFalse(health['coverage_complete'])
        self.assertEqual(health['searches_skipped'], 5)
        self.assertFalse(self.sleeps)


if __name__ == '__main__':
    unittest.main()
