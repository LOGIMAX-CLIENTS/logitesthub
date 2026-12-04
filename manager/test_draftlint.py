"""draftlint: report / list checks must tie each value to the record's own row (TC-637's first draft did not)."""
import unittest

import draftlint


def draft(*steps):
    return {'steps': [{'text': t} for t in steps]}


PAY = ("Select 'Cash' from the Payment mode dropdown (#payment_mode).",
       "Select 'Credit card' from the Payment mode dropdown (#payment_mode).")
REPORT = 'Navigate to {{base_url}}index.php/reports/scheme_payment_daterange.'


class Rows(unittest.TestCase):
    def test_loose_report_checks_are_caught(self):
        d = draft(*PAY, REPORT,
                  "Assert the text '{{rcpt_1}}' is visible.",               # a key only this record has: fine
                  "Assert the text 'Cash' is visible.",                     # a mode the test picked: other rows have it
                  "Assert the text '500.00' is visible.",                   # an amount: other rows have it
                  "Assert the Mode cell of row 1 (#report_payment_daterange tbody tr:nth-child(1) td:nth-child(10)) "
                  "contains 'Cash'.")                                       # by position
        p = draftlint.check(d)
        self.assertEqual([x['n'] for x in p], [5, 6, 7])
        self.assertTrue(all(x['kind'] == 'row' for x in p))
        n = draftlint.note(p)
        self.assertIn("Assert the row containing", n)
        self.assertNotIn('dropdown / hidden id check', n)

    def test_row_steps_pass(self):
        d = draft(*PAY, REPORT,
                  "Assert the row containing '{{rcpt_1}}' in the report table (#report_payment_daterange) shows 'Cash' "
                  "in the 'Mode' column.",
                  "Assert the row containing '{{rcpt_1}}' in the report table (#report_payment_daterange) shows "
                  "'500.00' in the 'Received Amount' column.")
        self.assertEqual(draftlint.check(d), [])

    def test_form_screen_not_checked(self):   # 'Cash' visible on the payment form itself is not a row check
        d = draft('Navigate to {{base_url}}index.php/payment/add.', *PAY, "Assert the text 'Cash' is visible.",
                  "Assert the text '500.00' is visible.")
        self.assertEqual(draftlint.check(d), [])

    def test_list_page_found_without_report_in_address(self):
        # any app: /payments/daterange or #/orders - the steps on it work with a table and nothing is saved there
        d = draft(*PAY, 'Navigate to {{base_url}}#/payments/daterange.',
                  "Select 'All' from the Show entries dropdown (#pay_tbl_length select).",
                  "Click the Search button (#search).", "Assert the text 'Cash' is visible.")
        self.assertEqual([x['n'] for x in draftlint.check(d)], [6])
        d = draft(*PAY, 'Navigate to {{base_url}}orders.', "Assert the text 'SO-7' is visible.",
                  "Assert the row containing 'SO-7' in the orders grid (#orders) shows 'Paid' in the 'Status' column.",
                  "Assert the text '900.00' is visible.")
        self.assertEqual([x['n'] for x in draftlint.check(d)], [6])

    def test_entry_screen_with_item_table_not_checked(self):   # a bill form has a line-item table, and it is saved
        d = draft('Navigate to {{base_url}}billing/add.', "Type '500.00' into the Rate field (#rate).",
                  "Assert the Amount cell (#item_table tbody tr:first-child td:nth-child(4)) shows '500.00'.",
                  "Assert the text '500.00' is visible.", 'Click the Save button (#save).')
        self.assertEqual(draftlint.check(d), [])

    def test_guessed_id_still_caught_with_both_tips(self):
        d = draft("Remember SQL \"SELECT id_scheme FROM scheme LIMIT 1\" as sch.",
                  "Assert the Scheme dropdown (#scheme) shows '{{sch}}'.", REPORT, "Assert the text '500.00' is visible.")
        p = draftlint.check(d)
        self.assertEqual([x['n'] for x in p], [2, 4])
        n = draftlint.note(p)
        self.assertIn('dropdown / hidden id check', n)
        self.assertIn('Assert the row containing', n)


if __name__ == '__main__':
    unittest.main()
