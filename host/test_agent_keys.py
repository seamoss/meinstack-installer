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
                json.dump({"claude": "sk-ant-api03-SECRET", "codex": "sk-SECRET"}, f)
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


if __name__ == "__main__":
    unittest.main()
