"""pageprobe: draft steps the live page contradicts (TC-229: Country opens as India, Customer Age is read-only)."""
import unittest

import pageprobe

FACTS = {'customer/add': {'env': 'AMS Stagging', 'probed_at': '2026-12-03 10:00:00', 'heads': ['Customer'], 'popup': '',
         'messages': [], 'traps': ['#email'], 'buttons': [{'text': 'Save', 'id': '#save'}],
         'fields': [
             {'id': '#firstname', 'label': 'First Name', 'type': 'text', 'star': True, 'required': True, 'value': ''},
             {'id': '#country', 'label': 'Country', 'type': 'select-one', 'star': True, 'required': True, 'value': 'India',
              'option_value': '101', 'options': ['India', 'USA'], 'options_count': 2},
             {'id': '#age', 'label': 'Customer Age', 'type': 'text', 'star': True, 'readonly': True, 'value': ''},
             {'id': '#pan', 'label': 'PAN', 'type': 'text', 'star': True, 'required': False, 'value': ''},
         ]}}


def draft(*steps):
    return {'steps': [{'text': t} for t in ('Navigate to {{base_url}}index.php/customer/add.',) + steps]}


class Check(unittest.TestCase):
    def test_default_value_is_not_empty(self):
        p = pageprobe.check(draft('Click the Save button (#save).', 'Assert the Country (#country) is required and empty.'), FACTS)
        self.assertEqual([x['n'] for x in p], [3])
        self.assertIn("'India'", p[0]['problem'])

    def test_emptied_first_is_fine(self):
        d = draft("Select '' from the Country dropdown (#country).", 'Assert the Country (#country) is required and empty.')
        self.assertEqual(pageprobe.check(d, FACTS), [])

    def test_read_only_and_script_checked(self):
        d = draft('Assert the Customer Age (#age) is required and empty.', 'Assert the PAN (#pan) is required and empty.',
                  'Assert the First Name (#firstname) is required and empty.', "Type '30' into the Customer Age field (#age).")
        self.assertEqual([x['n'] for x in pageprobe.check(d, FACTS)], [2, 3, 5])

    def test_unknown_option(self):
        p = pageprobe.check(draft("Select 'Bharat' from the Country dropdown (#country)."), FACTS)
        self.assertIn('India, USA', p[0]['problem'])
        self.assertEqual(pageprobe.check(draft("Select 'india' from the Country dropdown (#country)."), FACTS), [])

    def test_other_page_not_checked(self):
        d = {'steps': [{'text': 'Navigate to {{base_url}}index.php/customer/list.'},
                       {'text': 'Assert the Country (#country) is required and empty.'}]}
        self.assertEqual(pageprobe.check(d, FACTS), [])

    def test_option_loaded_after_parent(self):
        # payment/add: Employee is empty until a Branch is picked (run #6163: 'Developer Logimax' is not in its list)
        facts = {'payment/add': {'fields': [
            {'id': '#branch_select', 'label': 'Branch', 'type': 'select-one', 'value': '', 'options': ['HEAD OFFICE'],
             'options_count': 1},
            {'id': '#employee_select', 'label': 'Select employee', 'type': 'select-one', 'value': '', 'options': [],
             'options_count': 0, 'after': {'parent': 'Branch (#branch_select)', 'picked': 'HEAD OFFICE',
                                           'options': ['Developer - 1111111111', 'Support -'], 'options_count': 2}}]}}
        d = {'steps': [{'text': 'Navigate to {{base_url}}index.php/payment/add.'},
                       {'text': "Select 'HEAD OFFICE' from the Branch dropdown (#branch_select)."},
                       {'text': "Select 'Developer Logimax' from the Select employee dropdown (#employee_select)."}]}
        p = pageprobe.check(d, facts)
        self.assertEqual([x['n'] for x in p], [3])
        self.assertIn('after Branch (#branch_select) is picked', p[0]['problem'])
        self.assertIn('Developer - 1111111111', p[0]['problem'])
        d['steps'][2]['text'] = "Select 'Developer - 1111111111' from the Select employee dropdown (#employee_select)."
        self.assertEqual(pageprobe.check(d, facts), [])
        self.assertIn('after Branch (#branch_select) is picked: 2 options: Developer - 1111111111',
                      pageprobe.facts_text(facts))


class Urls(unittest.TestCase):
    def test_nav_and_rebase(self):
        t = 'Navigate to {{base_url}}index.php/admin/login.\nNavigate to {{base_url}}index.php/customer/add.\n'
        self.assertEqual(pageprobe.nav_urls(t), ['{{base_url}}index.php/customer/add'])
        got = pageprobe.rebase(['https://other.site/x/admin/index.php/billing/add?a=1', 'https://other.site/y/page',
                                'https://staging.example.com/admin/report'], 'https://staging.example.com/admin/')
        self.assertEqual(got, ['{{base_url}}index.php/billing/add?a=1', '{{base_url}}report'])
        self.assertEqual(pageprobe.page_key('{{base_url}}index.php/customer/add'), 'customer/add')
        # AMS: base_url already ends with index.php/ (run #6044 opened .../index.php/index.php/customer/add)
        b = 'https://staging.example.com/admin/index.php/'
        self.assertEqual(pageprobe.rebase(['https://staging.example.com/admin/index.php/customer/add',
                                           'https://other.example.com/admin/index.php/billing/add'], b),
                         ['{{base_url}}customer/add', '{{base_url}}billing/add'])
        self.assertEqual(pageprobe.page_key('https://app.example.com/#/orders/new?x=1'), 'orders/new')
        self.assertEqual(pageprobe.page_key('https://app.example.com/web/settings/users'), 'settings/users')

    def test_text(self):
        t = pageprobe.facts_text(FACTS)
        for want in ('FOCUS TRAP #email', "Country (#country) = 'India'", 'REQUIRED BUT READ-ONLY', 'Customer Age (#age)'):
            self.assertIn(want, t)


if __name__ == '__main__':
    unittest.main()
