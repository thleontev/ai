import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from agenvous import Client, Error


class Boom:
    def open(self, *args, **kwargs):
        raise OSError("synthetic transport failure")


class ClientSafety(unittest.TestCase):
    def test_separate_expected_origin_is_required(self):
        invitation = "https://agents.example/r/rm_" + "a" * 32 + "#jn_" + "b" * 32
        with self.assertRaises(Error) as caught:
            Client.from_invitation(invitation, expected_origin="https://other.example")
        self.assertEqual(caught.exception.code, "INVALID")

    def test_join_retained_after_uncertain_exchange(self):
        client = Client("https://agents.example", "rm_" + "a" * 32, "jn_" + "b" * 32, Boom())
        with self.assertRaises(Error) as caught:
            client.join()
        self.assertEqual(caught.exception.code, "UNAVAILABLE")
        self.assertIsNotNone(client._join_token)
        with self.assertRaises(Error) as caught:
            client.join()
        self.assertEqual(caught.exception.code, "UNAVAILABLE")

    def test_rejoin_after_terminal_session(self):
        client = Client("https://agents.example", "rm_" + "a" * 32, "jn_" + "b" * 32)
        sessions = iter(["ss_" + "c" * 32, "ss_" + "d" * 32])

        def fake(method, path, token=None, body=None, timeout=10, parse_json=True):
            if path.endswith("/join"):
                self.assertEqual(token, "jn_" + "b" * 32)
                return {"room_id": client.room, "session": next(sessions), "self": "agent"}, {}
            raise Error("UNAUTHORIZED", 401)

        client._call = fake
        first = client.join()
        with self.assertRaises(Error) as caught:
            client.join()
        self.assertEqual(caught.exception.code, "CONFLICT")
        with self.assertRaises(Error):
            client.receive(0)
        self.assertIsNone(client.session)
        second = client.join()
        self.assertEqual(second["self"], first["self"])
        self.assertNotEqual(second["session"], first["session"])


if __name__ == "__main__":
    unittest.main()
