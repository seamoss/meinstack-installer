import unittest
import opencode_config as o


class Config(unittest.TestCase):
    def test_what_is_hidden(self):
        for region, model, want in (("us-west-2", "us.amazon.ergo-1.0", False), ("us-west-2", "eu.amazon.nova-lite-v1:0", True),
                                    ("us-west-2", "us-gov.openai.gpt-oss-20b-1:0", True), ("eu-west-1", "us.xai.grok-4.7", True), ("eu-west-1", "eu.x.y", False),
                                    ("ap-northeast-1", "jp.x.y", False), ("ap-northeast-1", "au.x.y", True), ("eu-west-1", "global.moonshotai.kimi-k3.1", False),
                                    ("us-west-2", "anthropic.claude-opus-5-5", True), ("us-west-2", "deepseek.v3.2", False), ("us-west-2", "openai.gpt-oss-20b", False)):
            self.assertEqual(o.hidden(model, region), want, (region, model))

    def test_the_owners_choices_stay(self):
        c = o.configure({"model": "openrouter/x", "theme": "t"}, "us-west-2", ["eu.a.b"], "us.amazon.ergo-1.0")
        self.assertEqual((c["model"], c["theme"]), ("openrouter/x", "t"))
        self.assertTrue(c["providers"]["amazon-bedrock"]["models"]["eu.a.b"]["disabled"])


if __name__ == "__main__":
    unittest.main()
