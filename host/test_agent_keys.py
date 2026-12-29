import json, os, stat, tempfile, unittest
from unittest import mock
import agent_keys as k


class Keys(unittest.TestCase):
    def test_claude_key_kinds(self):
        self.assertEqual(k.claude_setting("sk-ant-oat01-x"), "CLAUDE_CODE_OAUTH_TOKEN")
        self.assertEqual(k.claude_setting("sk-ant-api03-x"), "ANTHROPIC_API_KEY")

    def test_nothing_is_printed_and_the_file_is_private(self):
        with tempfile.TemporaryDirectory() as d:
            src, env = d + "/in", d + "/service.env"
            with open(src, "w") as f:
                json.dump({"keys": {"claude": "sk-ant-api03-SECRET", "codex": "sk-SECRET"}}, f)
            done = mock.Mock(returncode=0)
            with mock.patch.object(k, "ENV", env), mock.patch.object(k.subprocess, "run", return_value=done) as run, \
                    mock.patch("builtins.print") as say:
                k.main(src)
            self.assertNotIn("SECRET", str(say.call_args_list))
            self.assertNotIn("SECRET", str(run.call_args_list[0].args))
            with open(env) as f:
                self.assertIn("ANTHROPIC_API_KEY=sk-ant-api03-SECRET\n", f.read())
            self.assertEqual(stat.S_IMODE(os.stat(env).st_mode), 0o600)

    def test_no_keys(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(k, "ENV", d + "/e"):
            k.main("/dev/null")
            with open(d + "/e") as f:
                self.assertIn("T3CODE_HOST=127.0.0.1", f.read())

    def test_a_second_run_keeps_the_other_keys(self):
        before = k.settings({"claude": "sk-ant-oat01-a", "openrouter": "or"})
        after = k.settings({"claude": "sk-ant-api03-b"}, before)
        self.assertEqual((after["OPENROUTER_API_KEY"], after["ANTHROPIC_API_KEY"]), ("or", "sk-ant-api03-b"))
        self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", after)

    def test_t3_is_told_about_agents_and_keeps_its_settings(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(k, "SETTINGS", d + "/u/settings.json"):
            k.offer(["mistral"])
            with open(k.SETTINGS) as f:
                data = json.load(f)
            data["theme"] = "x"
            k.write(k.SETTINGS, json.dumps(data))
            k.offer(["opencode"])
            with open(k.SETTINGS) as f:
                data = json.load(f)
            self.assertEqual((data["theme"], sorted(data["providerInstances"])), ("x", ["acpRegistry_mistral_vibe", "opencode"]))


if __name__ == "__main__":
    unittest.main()
