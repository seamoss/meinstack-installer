import json, os, sys, tempfile, threading, time, unittest
from unittest import mock
import ask


def program(d, body):
    path = d + "/tool"
    with open(path, "w") as f:
        f.write("#!%s\nimport json, sys, time\n%s" % (sys.executable, body))
    os.chmod(path, 0o755)
    return path


class Ask(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.d = t.name
        self.card = ask.Card(self.d, "x")
        self.seen = []
        show = self.card.show
        self.card.show = lambda **k: (show(**k), self.seen.append(dict(self.card.data)))

    def test_link_and_code(self):
        p = program(self.d, 'print("Docs: https://other.test/x\\n1. Open\\n   \\x1b[94mhttps://auth.test/dev\\x1b[0m\\n2. Enter\\n   ABCD-12345", flush=True); time.sleep(.6)')
        self.assertEqual(ask.tool(self.card, [p], wants_code=True, only="https://auth.test/"), (True, None))
        self.assertEqual((self.seen[0]["url"], self.seen[0]["code"]), ("https://auth.test/dev", "ABCD-12345"))

    def test_a_pasted_code_reaches_the_tool_and_is_removed(self):
        p = program(self.d, 'sys.stdout.write("visit https://c.test/a?b=1\\nPaste code here if prompted > "); sys.stdout.flush()\nif sys.stdin.readline() != "good#1\\n": print("Couldn\'t log in: no"); sys.exit(1)')

        def paste(code):
            while not self.seen:
                time.sleep(.05)
            with open(self.card.code_path, "w") as f:
                f.write(code)
        for code, want in (("good#1", (True, None)), ("bad", (False, "Couldn't log in: no"))):
            self.seen.clear()
            self.card.data = {"state": "starting"}
            t = threading.Thread(target=paste, args=(code,))
            t.start()
            self.assertEqual(ask.tool(self.card, [p], paste=True), want)
            t.join()
            self.assertFalse(os.path.exists(self.card.code_path))

    def test_mistral(self):
        body = '''for line in sys.stdin:
    m = json.loads(line); r = {}
    if m["method"] == "authenticate":
        meta = m["params"].get("_meta", {})
        done = meta.get("action") == "complete" and meta["attemptId"] == "a1"
        r = {"_meta": {"browser-auth-delegated": {"status": "%s"} if done else {"attemptId": "a1", "signInUrl": "https://auth.mistral.ai/d", "userCode": "U"}}}
    print(json.dumps({"jsonrpc": "2.0", "method": "note"})); print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}), flush=True)'''
        self.assertEqual(ask.mistral(self.card, program(self.d, body % "completed")), (True, None))
        self.assertEqual(self.seen[0]["code"], "U")
        self.assertFalse(ask.mistral(self.card, program(self.d, body % "pending"))[0])

    def test_tailscale(self):
        steps = iter([{"BackendState": "NeedsLogin", "AuthURL": ""}, {"BackendState": "NeedsLogin", "AuthURL": "https://login.tailscale.com/a/1"},
                      {"BackendState": "NeedsMachineAuth"}, {"BackendState": "Running"}])
        with mock.patch.object(ask, "tailscale_status", lambda: next(steps)), mock.patch.object(ask.time, "sleep"), \
                mock.patch.object(ask.subprocess, "Popen") as up, mock.patch.dict(os.environ, HOSTNAME_WANTED="m"):
            up.return_value.poll.return_value = None
            self.assertEqual(ask.tailscale(self.card), (True, None))
        self.assertEqual([s["url"].rsplit("/", 1)[1] for s in self.seen], ["1", "machines"])

    def test_a_crash_is_a_failure(self):
        with mock.patch.dict(ask.KINDS, x=lambda c: 1 / 0):
            ask.main("x", self.d)
        with open(self.d + "/x.json") as f:
            self.assertEqual(json.load(f)["state"], "failed")


if __name__ == "__main__":
    unittest.main()
