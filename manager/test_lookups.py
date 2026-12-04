"""Test Assistant lookups: values the draft depends on are read from the database, not asked of the tester
(Retail Dev chat t=90: "how many instalments does FIXED AMOUNT - 500 have?" was asked three turns in a row)."""
import unittest
from unittest import mock

import assistant
import envs

ENV = {'name': 'Dev', 'db_host': 'h', 'db_name': 'd', 'db_user': 'u', 'db_on_pc': 0}


class Lookups(unittest.TestCase):
    def test_runs_and_reports(self):
        def fake(env, sql):
            if 'bad_col' in sql:
                raise envs.DbError("The query failed: Unknown column 'bad_col'")
            return {'columns': ['id_scheme', 'total_installments'], 'rows': [['3', '11']], 'value': '3', 'count': 1}
        want = [{'why': 'instalments of the scheme', 'sql': "SELECT id_scheme, total_installments FROM scheme WHERE id_scheme=3"},
                {'why': 'broken', 'sql': 'SELECT bad_col FROM scheme'}] + [{'why': 'x', 'sql': 'SELECT 1'}] * 5
        with mock.patch.object(envs, 'db_query', side_effect=fake):
            res = assistant.run_lookups(want, ENV)
        self.assertEqual(len(res), assistant.MAX_LOOKUPS)
        self.assertTrue(res[0]['ok'])
        self.assertFalse(res[1]['ok'])
        note = assistant.lookups_note(res, 'Dev')
        self.assertIn('total_installments=11', note)
        self.assertIn("FAILED: The query failed: Unknown column 'bad_col'", note)
        self.assertIn('do not ask the user', note)

    def test_no_database(self):
        res = assistant.run_lookups([{'why': 'w', 'sql': 'SELECT 1'}], dict(ENV, db_host=''))
        self.assertFalse(res[0]['ok'])
        self.assertIn('no database', res[0]['error'])

    def test_write_is_refused(self):   # db_query itself refuses anything but one SELECT, before connecting
        res = assistant.run_lookups([{'why': 'w', 'sql': 'DELETE FROM scheme'}], ENV)
        self.assertFalse(res[0]['ok'])


if __name__ == '__main__':
    unittest.main()
