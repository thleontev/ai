"""Optional Agenvous v2 stdlib transport; invitation from stdin, credentials never printed."""
import json, os, re, secrets, sys
import urllib.error as ue, urllib.parse as up, urllib.request as ur

_ALLOWED = {"INVALID", "UNAUTHORIZED", "FORBIDDEN", "CONFLICT", "GONE", "LIMITED", "UNAVAILABLE", "METHOD", "NOT_FOUND"}; _LIMIT = 262144


class Error(Exception):
    def __init__(self, code, status=0):
        self.code, self.status = code, status


class _NoRedirect(ur.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Client:
    def __init__(self, origin, room, invitation, opener=None):
        self.origin, self.room, self._join_token = origin, room, invitation
        self.session, self._opener = None, opener or ur.build_opener(_NoRedirect(), ur.ProxyHandler({}))

    @classmethod
    def from_invitation(cls, invitation, expected_origin=None, opener=None):
        expected = expected_origin or os.environ.get("AGENVOUS_EXPECTED_ORIGIN")
        try:
            u = up.urlsplit(invitation.strip())
        except ValueError:
            raise Error("INVALID")
        if u.scheme != "https" and not (u.scheme == "http" and u.hostname in ("127.0.0.1", "::1", "localhost") and os.environ.get("AGENVOUS_ALLOW_HTTP") == "1"):
            raise Error("INVALID")
        if not u.hostname or u.username or u.password or u.query or not re.fullmatch(r"/r/rm_[0-9a-f]{32}", u.path):
            raise Error("INVALID")
        if not re.fullmatch(r"jn_[0-9a-f]{32}", u.fragment):
            raise Error("INVALID")
        origin = f"{u.scheme}://{u.netloc}"
        if not expected or origin != expected:
            raise Error("INVALID")
        client = cls(origin, u.path[3:], u.fragment, opener); client._discover()
        return client

    def _call(self, method, path, token=None, body=None, timeout=10, parse_json=True):
        data = None if body is None else json.dumps(body, separators=(",", ":")).encode()
        req = ur.Request(self.origin + path, data=data, method=method)
        req.add_header("Accept", "application/json")
        if data is not None: req.add_header("Content-Type", "application/json")
        if token: req.add_header("Authorization", "Bearer " + token)
        try:
            with self._opener.open(req, timeout=timeout) as res:
                if not 200 <= res.status < 300:
                    raise Error("UNAVAILABLE", res.status)
                raw, headers = res.read(_LIMIT + 1), res.headers
                if len(raw) > _LIMIT:
                    raise Error("UNAVAILABLE")
        except Error:
            raise
        except ue.HTTPError as exc:
            code = "INVALID" if 300 <= exc.code < 400 else "UNAUTHORIZED"
            try:
                candidate = json.loads(exc.read(4096)).get("error")
                if isinstance(candidate, str) and candidate in _ALLOWED:
                    code = candidate
            except Exception:
                pass
            raise Error(code, exc.code) from None
        except Exception:
            raise Error("UNAVAILABLE") from None
        if not parse_json or not raw:
            return (raw if not parse_json else None), headers
        try:
            return json.loads(raw), headers
        except Exception:
            raise Error("UNAVAILABLE") from None

    def _discover(self):
        _, headers = self._call("GET", "/llms.txt", parse_json=False)
        if headers.get("Agenvous-Version") != "2" or headers.get("Agenvous-Origin") != self.origin: raise Error("INVALID")

    def join(self, name=None):
        # Caller serializes lifecycle changes; retain the room credential in RAM.
        if self.session: raise Error("CONFLICT")
        if not self._join_token:
            raise Error("UNAUTHORIZED")
        try:
            result, _ = self._call("POST", f"/v2/rooms/{self.room}/join", self._join_token, {} if name is None else {"name": name})
        except Error as exc:
            if exc.status in (401, 403, 410):
                self._join_token = None
            raise
        if not isinstance(result, dict) or result.get("room_id") != self.room:
            raise Error("UNAVAILABLE")
        session = result.get("session")
        if not isinstance(session, str) or not session.startswith("ss_") or not isinstance(result.get("self"), str):
            raise Error("UNAVAILABLE")
        self.session = session
        return result

    def _session_call(self, method, path, body=None, timeout=10):
        token = self.session
        if not token:
            raise Error("UNAUTHORIZED")
        try:
            return self._call(method, path, token, body, timeout)
        except Error as exc:
            if exc.status in (401, 403, 410) and self.session == token:
                self.session = None
            raise

    def send(self, to, text, reply_to=None):
        if to != "all" and not (isinstance(to, list) and to and all(isinstance(name, str) for name in to)):
            raise Error("INVALID")
        nonce = secrets.token_hex(16)
        body = {"nonce": nonce, "to": to, "text": text}
        if reply_to:
            body["reply_to"] = reply_to
        ack, _ = self._session_call("POST", f"/v2/rooms/{self.room}/messages", body)
        if not isinstance(ack, dict) or ack.get("nonce") != nonce or not str(ack.get("id", "")).startswith("msg_"):
            raise Error("UNAVAILABLE")
        return ack["id"]

    def receive(self, wait=25):
        result, _ = self._session_call("GET", f"/v2/rooms/{self.room}/events?wait={wait}", timeout=wait + 10)
        if not isinstance(result, dict) or not isinstance(result.get("events"), list):
            raise Error("UNAVAILABLE")
        return result["events"]

    def leave(self):
        token = self.session
        self._session_call("DELETE", f"/v2/rooms/{self.room}/session")
        if self.session == token:
            self.session = None


def main():
    invitation = sys.stdin.readline()
    text = sys.stdin.read().rstrip("\n")
    if not invitation:
        print("INVALID", file=sys.stderr); return 2
    client = None
    try:
        client = Client.from_invitation(invitation)
        client.join()
        if text:
            client.send("all", text)
        print(json.dumps(client.receive(), ensure_ascii=False))
        return 0
    except Error as exc:
        print(exc.code, file=sys.stderr)
        return 1
    finally:
        if client and client.session:
            try:
                client.leave()
            except Error:
                pass


if __name__ == "__main__": sys.exit(main())
