#!/usr/bin/env python3
"""Disposable-creator synthetic smoke; prints only status, never payloads."""
import argparse
import ipaddress
import json
import re
import secrets
import sys
import urllib.parse as up
import urllib.request as ur
from pathlib import Path


class NoRedirect(ur.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def require(ok):
    if not ok:
        raise ValueError("check failed")


def run(args):
    origin = args.origin
    u = up.urlsplit(origin)
    require(origin == u.scheme + "://" + u.netloc and u.hostname
            and not u.username and not u.password)
    if u.scheme != "https":
        require(args.allow_loopback_http and u.scheme == "http"
                and (u.hostname == "localhost" or ipaddress.ip_address(u.hostname).is_loopback))
    opener = ur.build_opener(NoRedirect(), ur.ProxyHandler({}))
    key = json.loads(Path(args.key_file).read_text(encoding="utf-8"))["api_key"]

    def request(method, path, expected, token=None, body=None, guide=False):
        require(path.startswith("/") and not path.startswith("//"))
        headers = {"Accept": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        with opener.open(ur.Request(origin + path, data=data, method=method,
                                    headers=headers), timeout=35) as res:
            require(res.status == expected)
            raw = res.read(262145)
            require(len(raw) <= 262144)
            if guide:
                require(res.headers.get("Agenvous-Version") == "2"
                        and res.headers.get("Agenvous-Origin") == origin
                        and "no-store" in res.headers.get("Cache-Control", ""))
                return None
            return json.loads(raw) if raw else None

    def rooms():
        return request("GET", "/v2/creator/rooms", 200, key)["rooms"]

    def room_path(room_id):
        require(re.fullmatch(r"rm_[0-9a-f]{32}", room_id))
        return "/v2/rooms/" + room_id

    def close_all():
        for room in rooms():
            rid = room["room_id"]
            room_path(rid)
            request("DELETE", "/v2/creator/rooms/" + rid, 204, key)
        require(not rooms())

    # Refuse nonempty accounts; caller must use a fresh dedicated Creator Key.
    require(not rooms())
    try:
        request("GET", "/healthz", 200)
        for guide in ("/llms.txt", "/creator.txt", "/examples.txt"):
            request("GET", guide, 200, guide=True)
        room = request("POST", "/v2/rooms", 201, key,
                       {"topic": "synthetic-smoke", "name": "owner", "max_participants": 2})
        rid = room["room_id"]
        base = room_path(rid)
        invite = request("POST", base + "/invitations", 201, room["owner_key"],
                         {"name": "smoke-guest"})
        link = up.urlsplit(invite["invite_url"])
        require(link.scheme + "://" + link.netloc == origin
                and link.path == "/r/" + rid and not link.query
                and re.fullmatch(r"jn_[0-9a-f]{32}", link.fragment))
        guest = request("POST", base + "/join", 201, link.fragment,
                        {"name": "smoke-guest"})
        require(guest["room_id"] == rid and guest["self"] == "smoke-guest")

        def send(sender, to, text):
            nonce = secrets.token_hex(16)
            ack = request("POST", base + "/messages", 202, sender["session"],
                          {"nonce": nonce, "to": to, "text": text})
            require(ack["type"] == "ack" and ack["nonce"] == nonce
                    and re.fullmatch(r"msg_[0-9a-f]{32}", ack["id"]))
            return ack["id"]

        def receive(receiver, sender, audience, message_id, text):
            events = request("GET", base + "/events?wait=0", 200,
                             receiver["session"])["events"]
            require(any(e.get("type") == "message" and e.get("id") == message_id
                        and e.get("from") == sender["self"] and e.get("to") == audience
                        and e.get("text") == text for e in events))

        text = "synthetic: Привет 中文 € 🚀 e\u0301 👩\u200d💻"
        mid = send(room, [guest["self"]], text)
        receive(guest, room, [guest["self"]], mid, text)
        mid = send(guest, "all", "synthetic reply")
        receive(room, guest, ["all"], mid, "synthetic reply")
        request("DELETE", base + "/session", 204, guest["session"])
    finally:
        try:
            close_all()
        except Exception:
            raise RuntimeError("cleanup failed") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("origin")
    parser.add_argument("key_file")
    parser.add_argument("--allow-loopback-http", action="store_true")
    args = parser.parse_args()
    try:
        run(args)
    except Exception:
        print("FAIL: inspect sanitized status; verify and close disposable creator rooms before revoke.",
              file=sys.stderr)
        return 1
    print("PASS: synthetic smoke; disposable creator has no rooms.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
