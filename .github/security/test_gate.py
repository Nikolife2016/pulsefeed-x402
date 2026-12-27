import datetime as dt
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import gate

TODAY = dt.date(2026, 12, 27)
PAIR = ("example-pkg", "1.0.0")
GRAPH = {"fixture": {"runtime": {PAIR}, "dev": set()}}
FINDING = (*PAIR, "GHSA-abcd-efgh-ijkl", "high", "npm", "https://github.com/advisories/GHSA-abcd-efgh-ijkl")


class GateTests(unittest.TestCase):
    def test_clean(self):
        self.assertEqual(gate.report(GRAPH, [], [], TODAY)["state"], "PASS")

    def test_high_and_critical(self):
        for severity in ("high", "critical"):
            finding = (*FINDING[:3], severity, *FINDING[4:])
            self.assertEqual(gate.report(GRAPH, [finding], [], TODAY)["state"], "BLOCK")

    def test_waiver_has_owner_and_exclusive_expiry(self):
        rule = dict(package=PAIR[0], version=PAIR[1], advisory=FINDING[2],
                    owner="maintainer", reason="test", expires_utc="2026-12-28")
        self.assertEqual(gate.report(GRAPH, [FINDING], [rule], TODAY)["state"], "PASS")
        self.assertEqual(gate.report(GRAPH, [FINDING], [rule], TODAY + dt.timedelta(days=1))["state"], "BLOCK")
        with self.assertRaises(ValueError):
            gate.report(GRAPH, [FINDING], [dict(rule, owner="")], TODAY)

    def test_partial_osv_is_unknown(self):
        for response in ({"results": []}, {"results": [{"next_page_token": "more"}]}):
            with patch.object(gate, "request", return_value=response), self.assertRaises(ValueError):
                gate.osv_batch([PAIR])

    def test_missing_network_is_exit_two(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "inventory.json"
            p.write_text(json.dumps(dict(complete=True, packages=[PAIR])))
            with patch("sys.argv", ["gate", "--inventory", f"fixture={p}"]), \
                 patch.object(gate, "scan", side_effect=OSError("network unavailable")):
                self.assertEqual(gate.main(), 2)

    def test_unlisted_installed_package_is_unknown(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp)
            (p / "package-lock.json").write_text(json.dumps(dict(lockfileVersion=3, packages={"": {}})))
            f = p / "node_modules/foo/package.json"
            f.parent.mkdir(parents=True)
            f.write_text('{"name":"foo","version":"1.0.0"}')
            with self.assertRaises(ValueError):
                gate.lock_graph(p / "package-lock.json", p)


if __name__ == "__main__":
    unittest.main()
