import json
import unittest
import phone_report


class Report(unittest.TestCase):
    def test_always_fits_a_parameter(self):
        s = {"verdict": "BUSY", "mode": "live", "idle_seconds": 0, "idle_limit_seconds": 3600, "checked_at": "2027-01-01T00:00:00Z", "stop_requested": False}
        small = json.loads(phone_report.report(dict(s, holding={"t3": ["busy", "1 agent run"]})))
        self.assertEqual((small["holding"], small["mode"]), ({"t3": ["busy", "1 agent run"]}, "live"))
        big = phone_report.report(dict(s, holding={"p%d" % i: ["unknown", "\u4e16" * 900] for i in range(20)}))
        self.assertLessEqual(len(big), 4000)
        self.assertEqual(len(json.loads(big)["holding"]), 12)


if __name__ == "__main__":
    unittest.main()
