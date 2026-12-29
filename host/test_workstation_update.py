import os, shutil, subprocess, tempfile, unittest
from unittest import mock

import agent_guard as g
import workstation_update as u

NOW = g.parse_utc("2026-12-28T12:00:00Z")


class Versions(unittest.TestCase):
    def test_only_stable(self):
        for text, want in (("v0.1.19", "0.1.19"), ("opencode v2.6.7\n", "2.6.7"), ("gh version 2.108.0 (2026-12-16)\nhttps://x/v9.9.9", "2.108.0")):
            self.assertEqual(u.version(text), want)
        for text in ("0.1.19-nightly.20261228.6939", "0.0.2-alpha", "1.2.3+x", "latest", "1.2"):
            with self.assertRaises(ValueError):
                u.version(text)

    def test_never_goes_back(self):
        self.assertTrue(u.newer("0.1.100", "0.1.18"))
        self.assertFalse(u.newer("0.1.18", "0.1.18"))
        self.assertFalse(u.newer("0.1.9", "0.1.18"))

    def test_apt_output(self):
        out = "Inst tailscale [1.106.6] (1.108.0 Tailscale:noble [amd64])\nConf tailscale (1.108.0 Tailscale:noble [amd64])\n"
        self.assertEqual(u.apt_pending(out), {"tailscale": ("1.106.6", "1.108.0")})
        self.assertEqual(u.apt_pending("0 upgraded, 0 newly installed"), {})


class When(unittest.TestCase):
    def test_needs_a_long_quiet_seen_just_now(self):
        ok = {"verdict": "IDLE", "idle_seconds": 600, "checked_at": "2026-12-28T11:59:00Z"}
        self.assertTrue(u.long_quiet(ok, NOW))
        for bad in ({"verdict": "BUSY"}, {"idle_seconds": 599}, {"checked_at": "2026-12-28T11:50:00Z"}):
            self.assertFalse(u.long_quiet(dict(ok, **bad), NOW), bad)

    def test_unknown_is_not_quiet_but_keep_on_time_is(self):
        for name, state, want in (("t3", g.BUSY, False), ("t3", g.UNKNOWN, False), ("keep_warm", g.BUSY, True), ("updates", g.BUSY, True)):
            with mock.patch.object(u, "guard_config", dict), mock.patch.object(g, "gather", lambda c: {name: (state, ""), "x": (g.IDLE, "")}):
                self.assertEqual(u.quiet_now(), want, name)


class Install(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        for name in ("UPDATE_LOCK", "DRAINING"):
            p = mock.patch.object(g, name, os.path.join(d.name, name))
            p.start()
            self.addCleanup(p.stop)
        self.ran = []

    def step(self, name, fail=False):
        def apply():
            self.assertEqual(g.probe_updates()[0], g.BUSY)  # the guard sees it and holds the machine
            self.ran.append(name)
            if fail:
                raise RuntimeError("no")
        return name, "1.0.0", "1.0.1", apply

    def test_one_failure_does_not_stop_the_rest(self):
        done, errors, finished = u.install([self.step("a", True), self.step("b")], lambda: True)
        self.assertEqual((self.ran, [d[0] for d in done], errors, finished), (["a", "b"], ["b"], ["a: no"], True))
        self.assertEqual(g.probe_updates()[0], g.IDLE)

    def test_stops_when_work_starts(self):
        answers = iter([True, False])
        done, _, finished = u.install([self.step("a"), self.step("b")], lambda: next(answers))
        self.assertEqual((self.ran, finished), (["a"], False))

    def test_leaves_a_machine_that_is_stopping_alone(self):
        open(g.DRAINING, "w").close()
        self.assertFalse(u.install([self.step("a")], lambda: True)[2])
        self.assertEqual(self.ran, [])

    def test_find(self):
        def down():
            raise OSError("down")
        checks = [("claude", lambda: ("1.0.0", "1.0.1", None)), ("codex", lambda: ("1.0.1", "1.0.0", None)),
                  ("gh", down), ("docker", lambda: None), ("tailscale", lambda: ("1", "2", None)), ("t3", lambda: ("1.0.0", "2.0.0", None))]
        pending, errors = u.find(["t3"], checks)
        self.assertEqual(([p[0] for p in pending], errors), (["claude", "tailscale"], ["gh: down"]))


class Harness(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.d = d.name
        os.mkdir(self.d + "/bin")
        for name, value in (("BIN", self.d + "/bin"), ("HARNESSES", self.d + "/harness")):
            p = mock.patch.object(u, name, value)
            p.start()
            self.addCleanup(p.stop)

    def put(self, want, says=None):
        def unpack(folder):
            with open(folder + "/tool", "w") as f:
                f.write("#!/bin/sh\necho %s\n" % (says or want))
            os.chmod(folder + "/tool", 0o755)
            return "tool"
        u.switch_to("tool", want, unpack)

    def test_switches_and_keeps_one_old_version(self):
        for v in ("1.0.9", "1.0.10", "1.0.11"):
            self.put(v)
            self.assertEqual(u.sh([self.d + "/bin/tool"]).strip(), v)
        self.assertEqual(sorted(os.listdir(self.d + "/harness/tool")), ["1.0.10", "1.0.11"])

    def test_a_version_in_use_is_kept(self):
        self.put("1.0.0")
        running = self.d + "/harness/tool/1.0.0/sleep"
        shutil.copy("/bin/sleep", running)
        p = subprocess.Popen([running, "60"])
        try:
            self.put("1.0.1")
            self.put("1.0.2")
            self.assertIn("1.0.0", os.listdir(self.d + "/harness/tool"))
        finally:
            p.kill()
            p.wait()

    def test_a_broken_download_changes_nothing(self):
        self.put("1.0.0")
        with self.assertRaises(RuntimeError):
            self.put("1.0.1", says="oops")
        self.assertEqual(u.sh([self.d + "/bin/tool"]).strip(), "1.0.0")
        self.assertEqual(os.listdir(self.d + "/harness/tool"), ["1.0.0"])


class Main(unittest.TestCase):
    QUIET = {"verdict": "IDLE", "idle_seconds": 900, "checked_at": "2026-12-28T11:59:30Z"}

    def run_main(self, status, pending=(), result=([], [], True), state=None):
        """Returns the groups it looked at, and the state it left."""
        with tempfile.TemporaryDirectory() as d:
            g.write_json(d + "/status.json", status)
            g.write_json(d + "/state.json", state or {})
            with mock.patch.object(u, "STATE", d + "/state.json"), mock.patch.object(u, "CONFIG", d + "/none"), mock.patch.object(g, "RUN_DIR", d), \
                    mock.patch.object(u, "sh"), mock.patch.object(u, "find", return_value=(list(pending), [])) as find, \
                    mock.patch.object(u, "install", return_value=result), mock.patch.object(u.time, "time", return_value=NOW):
                u.main()
                return ["harness" if c[0][1] is u.HARNESS else "rest" for c in find.call_args_list], u.read_json(d + "/state.json")

    def test_harnesses_do_not_wait_for_quiet(self):
        self.assertEqual(self.run_main(dict(self.QUIET, verdict="BUSY"))[0], ["harness"])
        self.assertEqual(self.run_main({})[0], ["harness"])
        self.assertEqual(self.run_main(self.QUIET)[0], ["harness", "rest"])

    def test_schedule(self):
        later = {"next": NOW + 60}
        self.assertEqual(self.run_main(self.QUIET, state={"harness": later, "rest": later})[0], [])
        self.assertEqual(self.run_main(self.QUIET, state={"harness": later})[0], ["rest"])
        self.assertEqual(self.run_main(self.QUIET)[1]["rest"]["next"], NOW + u.EVERY)
        self.assertEqual(self.run_main(self.QUIET, ["x"], ([], ["t3: no"], True))[1]["rest"]["next"], NOW + u.RETRY)
        cut_short = self.run_main(self.QUIET, ["x"], ([("gh", "1", "2")], [], False))[1]
        self.assertNotIn("next", cut_short["rest"])  # so it carries on at the next quiet moment
        self.assertEqual(cut_short["updated"]["gh"]["to"], "2")


if __name__ == "__main__":
    unittest.main()
