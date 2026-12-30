import fcntl, json, os, sqlite3, tempfile, unittest
from unittest import mock
import agent_guard as g

CFG = dict(g.DEFAULTS)
OK = {"a": (g.IDLE, ""), "b": (g.IDLE, "")}
NOW = g.parse_utc("2026-12-28T12:00:00Z")


class Decide(unittest.TestCase):
    def tick(self, minutes, probes=OK, step=60, requested=False, state=None):
        state, verdict, t = state or {}, None, 1000.0
        for _ in range(minutes + 1):
            verdict, _, state = g.decide(probes, state, t, requested, CFG)
            t += step
        return verdict, state, t

    def test_stops_only_after_full_window(self):
        self.assertEqual(self.tick(44)[0], "IDLE")
        self.assertEqual(self.tick(45)[0], "STOP")

    def test_busy_and_unknown_both_hold(self):
        for bad in (g.BUSY, g.UNKNOWN):
            self.assertEqual(self.tick(500, dict(OK, a=(bad, "")))[0], "BUSY")

    def test_one_busy_tick_restarts_the_window(self):
        _, state, t = self.tick(44)
        _, _, state = g.decide(dict(OK, a=(g.BUSY, "")), state, t, False, CFG)
        self.assertEqual(g.decide(OK, state, t + 60, False, CFG)[0], "IDLE")

    def test_gap_in_watching_restarts_the_window(self):
        _, state, t = self.tick(44)
        self.assertEqual(g.decide(OK, state, t + 3600, False, CFG)[0], "IDLE")

    def test_state_from_a_previous_boot_is_ignored(self):
        self.assertEqual(g.decide(OK, {"last_tick": 9e5, "idle_since": 10}, 60, False, CFG)[0], "IDLE")

    def test_no_probes_never_stops(self):
        self.assertEqual(g.decide({}, {}, 1e6, True, CFG)[0], "BUSY")

    def test_request_skips_wait_but_not_work(self):
        self.assertEqual(g.decide(OK, {}, 100, True, CFG)[0], "STOP")
        self.assertEqual(g.decide(dict(OK, a=(g.BUSY, "")), {}, 100, True, CFG)[0], "BUSY")


class Tags(unittest.TestCase):
    def test_keep_warm(self):
        for tag, want in ((None, g.IDLE), ("2026-12-28T11:59:59Z", g.IDLE), ("2026-12-28T14:00:00Z", g.BUSY),
                          ("2026-12-28T16:00:30Z", g.BUSY), ("2027-12-28T12:00:00Z", g.UNKNOWN), ("soon", g.UNKNOWN)):
            self.assertEqual(g.keep_warm(tag, NOW, 4)[0], want, tag)

    def test_stop_request_must_be_from_this_boot_and_recent(self):
        for tag, boot, want in ((None, NOW - 600, False), ("2026-12-28T11:59:00Z", NOW - 600, True),
                                ("2026-12-28T11:59:00Z", NOW - 30, False), ("2026-12-28T10:00:00Z", NOW - 9e4, False),
                                ("junk", 0, False)):
            self.assertEqual(g.stop_requested(tag, NOW, boot, 60), want, tag)


class Leases(unittest.TestCase):
    def test_held_released_and_hostile(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "make.1")
            f = open(p, "w")
            fcntl.flock(f, fcntl.LOCK_EX)
            self.assertEqual(g.probe_leases(d)[0], g.BUSY)
            f.close()
            self.assertEqual(g.probe_leases(d)[0], g.IDLE)
            os.symlink("/etc/passwd", os.path.join(d, "link"))
            with self.assertRaises(OSError):  # gather() turns this into unknown, which holds
                g.probe_leases(d)


V = "orchestration_v2_"
TABLES = {
    V + "projection_threads": "thread_id, deleted_at", V + "projection_runs": "thread_id, status",
    V + "projection_runtime_requests": "thread_id, status", V + "projection_subagents": "thread_id, status",
    V + "projection_provider_threads": "thread_id, payload_json", V + "effect_outbox": "thread_id, status",
    "workflow_runs": "status", "scheduled_tasks": "enabled, last_run_status, next_run_at",
}
SOON = "2026-12-28T12:15:00.999Z"


class T3Records(unittest.TestCase):
    def read(self, *rows, drop=None):
        with tempfile.TemporaryDirectory() as d:
            db = sqlite3.connect(d + "/t3.sqlite")
            for name, cols in TABLES.items():
                if name != drop:
                    db.execute("CREATE TABLE %s (%s)" % (name, cols))
            db.executemany("INSERT INTO %sprojection_threads VALUES (?, ?)" % V, [("live", None), ("gone", "x")])
            for table, *vals in rows:
                db.execute("INSERT INTO %s VALUES (%s)" % (table, ",".join("?" * len(vals))), vals)
            db.commit()
            db.close()
            return g.read_t3(d + "/t3.sqlite", SOON)

    def test_finished_work_is_idle(self):
        done = [(V + "projection_runs", "live", s) for s in ("completed", "interrupted", "failed", "cancelled", "rolled_back")]
        done += [(V + "projection_runtime_requests", "live", s) for s in ("resolved", "expired", "cancelled")]
        done += [(V + "projection_subagents", "live", "idle"), (V + "effect_outbox", "live", "succeeded"),
                 (V + "projection_provider_threads", "live", "{}"), (V + "projection_provider_threads", "live", '{"pendingBackgroundTasks": []}'),
                 ("workflow_runs", "completed"), ("scheduled_tasks", 1, "succeeded", "2026-12-28T12:16:00.000Z"),
                 ("scheduled_tasks", 0, "never", "2026-12-28T12:01:00.000Z"), ("scheduled_tasks", 1, "never", None)]
        self.assertEqual(self.read(*done), [])

    def test_question_left_after_a_restart_holds(self):  # its run is already cancelled by then
        self.assertEqual(self.read((V + "projection_runs", "live", "cancelled"),
                                   (V + "projection_runtime_requests", "live", "pending")),
                         ["1 waiting for your answer or approval"])

    def test_each_kind_of_open_work_holds(self):
        for row in [(V + "projection_runs", "live", s) for s in ("queued", "preparing", "starting", "running", "waiting", "brand_new", None)] + [
                (V + "projection_runs", "unlisted", "running"), (V + "projection_subagents", "live", "running"),
                (V + "projection_provider_threads", "live", '{"pendingBackgroundTasks": [{}]}'),
                (V + "projection_provider_threads", "live", "not json"), (V + "effect_outbox", "live", "pending"),
                ("workflow_runs", "waiting"), ("scheduled_tasks", 1, "running", None),
                ("scheduled_tasks", 1, "never", "2026-12-28T12:10:00.000Z")]:
            self.assertEqual(len(self.read(row)), 1, row)

    def test_deleted_threads_do_not_hold(self):
        self.assertEqual(self.read((V + "projection_runs", "gone", "running"),
                                   (V + "projection_runtime_requests", "gone", "pending")), [])

    def test_a_changed_database_raises(self):  # gather() turns this into unknown, which holds
        for name in TABLES:
            with self.assertRaises(sqlite3.Error):
                self.read(drop=name)
        with self.assertRaises(sqlite3.Error):
            g.read_t3("/nonexistent/t3.sqlite", SOON)


class Setting(unittest.TestCase):
    def test_tag(self):
        for tag, want in ((None, ("log-only", 45)), ("off", ("on-request", 45)), ("15", ("live", 15)), ("240", ("live", 240))):
            self.assertEqual(g.idle_setting(tag, CFG), want)
        for bad in ("", "0", "14", "241", "-30", "30.5", "on", "OFF", " 45", "\u0664\u0665", "9" * 30):
            self.assertEqual(g.idle_setting(bad, CFG)[0], "log-only", bad)
        self.assertEqual(g.idle_setting(None, dict(CFG, mode="live"))[0], "live")
        self.assertEqual(g.idle_setting("off", dict(CFG, mode="live"))[0], "on-request")

    def test_when_it_acts(self):
        for mode, requested, want in (("live", False, True), ("live", True, True), ("on-request", True, True),
                                      ("on-request", False, False), ("log-only", True, False)):
            self.assertEqual(g.should_stop("STOP", mode, requested), want)
        for verdict in ("BUSY", "IDLE"):
            self.assertFalse(g.should_stop(verdict, "live", True))


class Tick(unittest.TestCase):
    """main() with a fake host: what it reads each minute, and whether it powers off."""
    def run_ticks(self, tags, probes=OK, minutes=1, config=None):
        """`tags` is the instance's tags, or a function of the minute; an exception means no metadata."""
        stops = []
        with tempfile.TemporaryDirectory() as d:
            with open(d + "/config", "w") as f:
                json.dump(config or {}, f)
            for minute in range(minutes):
                def imds(path):
                    t = tags(minute) if callable(tags) else tags
                    if isinstance(t, Exception):
                        raise t
                    return t.get(path.rsplit("/", 1)[1])
                with mock.patch.multiple(g, CONFIG=d + "/config", RUN_DIR=d, DRAINING=d + "/draining", imds=imds,
                                         gather=lambda cfg: probes, uptime_seconds=lambda: 5000.0 + minute * 60,
                                         drain_and_stop=lambda cfg, why: stops.append(minute) or True), mock.patch("builtins.print"):
                    g.main()
            with open(d + "/status.json") as f:
                return stops, json.load(f)

    def test_stops_after_the_chosen_time(self):
        self.assertEqual(self.run_ticks({"IdleStop": "15"}, minutes=16)[0], [15])
        self.assertEqual(self.run_ticks({"IdleStop": "15"}, dict(OK, a=(g.BUSY, "")), 60)[0], [])
        self.assertEqual(self.run_ticks({"IdleStop": "15"}, dict(OK, a=(g.UNKNOWN, "")), 60)[0], [])

    def test_off_and_unset_never_stop_by_themselves(self):
        for tags in ({"IdleStop": "off"}, {}, {"IdleStop": "soon"}, OSError("no metadata")):
            self.assertEqual(self.run_ticks(tags, minutes=300)[0], [])

    def test_turning_it_on_starts_a_new_window(self):
        stops, _ = self.run_ticks(lambda m: {"IdleStop": "off" if m < 100 else "30"}, minutes=131)
        self.assertEqual(stops, [130])

    def test_a_request_works_while_off(self):
        tags = {"IdleStop": "off", "StopRequested": g.dt.datetime.now(g.dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
        self.assertEqual(self.run_ticks(tags)[0], [0])
        self.assertEqual(self.run_ticks(tags, dict(OK, a=(g.BUSY, "")))[0], [])
        self.assertEqual(self.run_ticks({"StopRequested": tags["StopRequested"]})[0], [])

    def test_status_shows_the_setting_in_use(self):
        _, status = self.run_ticks({"IdleStop": "60"}, minutes=3)
        self.assertEqual((status["mode"], status["idle_limit_seconds"], status["idle_seconds"]), ("live", 3600, 120))


class Containers(unittest.TestCase):
    def probe(self, *policies, answer=None):
        def run(*cmd, **_):
            return "".join("id%d\n" % i for i in range(len(policies))) if "ps" in cmd else "".join(p + "\n" for p in policies) if answer is None else answer
        with mock.patch.object(g, "run", run), mock.patch.object(g.pwd, "getpwnam", return_value=mock.Mock(pw_uid=2000)):
            return g.probe_docker({"agent_user": "agent"})

    def test_only_others_hold(self):
        self.assertEqual(self.probe(), (g.IDLE, "none"))
        self.assertEqual(self.probe("unless-stopped", "always")[0], g.IDLE)
        self.assertEqual(self.probe("unless-stopped", "no", "on-failure", ""), (g.BUSY, "3 running"))
        self.assertEqual(self.probe("no"), (g.BUSY, "1 running"))

    def test_unreadable_is_busy(self):
        self.assertEqual(self.probe("always", "always", answer="always\n")[0], g.UNKNOWN)
        self.assertEqual(self.probe("always", answer="surprise\n")[0], g.BUSY)
        self.assertEqual(self.probe("always", answer="")[0], g.UNKNOWN)


class Processes(unittest.TestCase):
    T3 = "0::/u/app.slice/t3code.service"
    AGENT = "0::/u/app-t3code-agents.slice/x.slice/t3code-claude-1.scope"

    def work(self, comm, args, cgroup, age=5, parents=(), cfg=dict(CFG, t3=True)):
        """`parents` runs from the nearest one up; T3 itself is always above them."""
        chain = [(comm, args, age)] + [(c, a, 999) for c, a in parents] + [("t3", [g.T3_RUNTIME + "t3", "serve"], 999)]
        procs = [g.Proc(i, i + 1, 2000, c, cgroup, a, n) for i, (c, a, n) in enumerate(chain)]
        return g.is_work(procs[0], {p.pid: p for p in procs}, cfg)

    def test_t3_browser_left_open(self):
        browser = "/home/agent/.t3/tools/chrome-headless-shell/linux64/159.0.0.0/chrome-headless-shell"
        scope = "0::/user.slice/user-2000.slice/user@2000.service/app.slice/app-org.chromium.Chromium-42.scope"
        self.assertFalse(self.work("chrome-headless", [browser, "--headless"], scope, age=9999))
        self.assertTrue(self.work("chrome-headless", [browser], "0::/user.slice/user-2000.slice/session-1.scope"))
        self.assertTrue(self.work("chrome", ["/usr/bin/chrome"], scope))
        self.assertTrue(self.work("node", ["node", "test.js", browser], scope))

    def test_t3_and_its_short_helpers_are_not_work(self):
        self.assertFalse(self.work("t3", [g.T3_RUNTIME + "t3", "serve"], self.T3, 999))
        self.assertFalse(self.work("sh", ["/bin/sh", "-c", "read -r _ <&4 || exit 1"], self.T3, 999))
        self.assertFalse(self.work("npm outdated", ["npm outdated @openai/codex"], self.T3))
        self.assertFalse(self.work("node", ["node", "x"], self.T3, parents=[("npm", ["npm view x"])]))
        self.assertFalse(self.work("codex", ["codex", "app-server"], self.T3))
        self.assertTrue(self.work("git", ["git", "clone", "x"], self.T3, 61))

    def test_terminals_count_once_something_runs(self):
        prompt = ("bash", ["-bash"])
        self.assertFalse(self.work(*prompt, self.T3, 999))
        self.assertFalse(self.work("bash", ["/bin/bash", "-l"], self.T3, 999))
        for comm, args, above in (("make", ["make"], [prompt]), ("claude", ["claude"], [prompt]),
                                  ("cc", ["cc"], [("make", ["make"]), prompt]), ("bash", ["bash", "build.sh"], [prompt])):
            self.assertTrue(self.work(comm, args, self.T3, 1, above), args)

    def test_terminals_in_their_own_group(self):
        scope = "0::/u/app-t3code.slice/app-t3code-agents.slice/t3code-terminal-5b7e.scope"
        self.assertFalse(self.work("bash", ["/bin/bash"], scope, 9999))
        self.assertTrue(self.work("make", ["make"], scope, 1, [("bash", ["/bin/bash"])]))
        self.assertTrue(self.work("bash", ["/bin/bash", "build.sh"], scope))
        self.assertTrue(self.work("bash", ["/bin/bash"], self.AGENT))

    def test_agent_groups(self):
        self.assertFalse(self.work("opencode", ["opencode", "serve"], self.AGENT, 999))
        self.assertFalse(self.work("vibe-acp", ["/home/agent/.t3/tools/mistral-vibe/3.2.8/linux-x86_64/vibe-acp"], self.AGENT, 999))
        self.assertFalse(self.work("sleep", ["sleep", "2147483647"], self.AGENT, 999))
        self.assertTrue(self.work("node", ["node", "server.js"], self.AGENT))
        self.assertTrue(self.work("sleep", ["sleep", "300"], self.AGENT))

    def test_elsewhere(self):
        self.assertTrue(self.work("opencode", ["opencode", "serve"], "0::/u/session-3.scope"))
        self.assertTrue(self.work("vibe-acp", ["vibe-acp", "--setup"], "0::/u/session-3.scope"))
        self.assertFalse(self.work("dockerd", ["dockerd"], "0::/u/docker.service"))
        self.assertFalse(self.work("gpg-agent", ["/usr/bin/gpg-agent", "--supervised"], "0::/u/app.slice/gpg-agent.service", 9999))
        self.assertFalse(self.work("at-spi-bus-laun", ["/usr/libexec/at-spi-bus-launcher"], "0::/u/session.slice/at-spi-dbus-bus.service", 9999))
        self.assertTrue(self.work("at-spi-bus-laun", ["/usr/libexec/at-spi-bus-launcher"], "0::/u/session-3.scope"))
        inside = "0::/user.slice/user@2000.service/user.slice/docker-%s.scope" % ("a1" * 32)
        on = dict(CFG, t3=True, docker=True)
        self.assertFalse(self.work("redis", ["redis"], inside, 9999, cfg=on))  # the container check decides
        self.assertFalse(self.work("sh", ["sh"], inside + "/init", 9999, cfg=on))
        self.assertTrue(self.work("redis", ["redis"], inside, 9999, cfg=dict(on, docker=False)))
        self.assertTrue(self.work("redis", ["redis"], "0::/u/docker-mine.scope", 9999, cfg=on))
        self.assertTrue(self.work("opencode", ["opencode"], self.AGENT, cfg=CFG))  # no T3 check: no benefit of the doubt


if __name__ == "__main__":
    unittest.main()
