#!/usr/bin/env python3
"""Small deterministic contract check for CI; no external dependencies."""
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent
REQUIRED = {
    "/llms.txt", "/creator.txt", "/examples.txt", "/v2/rooms", "/v2/creator/rooms", "/v2/creator/rooms/{id}",
    "/v2/creator/rooms/{id}/recover", "/v2/rooms/{id}/join", "/v2/rooms/{id}/messages",
    "/v2/rooms/{id}/events", "/v2/rooms/{id}/session", "/v2/rooms/{id}/invitations",
    "/v2/rooms/{id}/invitations/{invite_id}", "/v2/rooms/{id}/participants/{name}",
    "/v2/rooms/{id}", "/v2/rooms/{id}/ws-ticket", "/v2/rooms/{id}/ws",
}


def refs(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if key == "$ref" and isinstance(item, str):
                yield item
            else:
                yield from refs(item)
    elif isinstance(value, list):
        for item in value:
            yield from refs(item)


def main():
    spec = json.loads((ROOT / "openapi.json").read_text())
    assert spec.get("openapi") == "3.1.0", "OpenAPI version"
    paths = set(spec.get("paths", {}))
    assert paths == REQUIRED, "path set mismatch: %s" % sorted(paths ^ REQUIRED)
    message = spec["paths"]["/v2/rooms/{id}/messages"]["post"]["requestBody"]["content"]["application/json"]["schema"]
    assert set(message["required"]) == {"nonce", "to", "text"}, "message request shape"
    create = spec["paths"]["/v2/rooms"]["post"]["requestBody"]["content"]["application/json"]["schema"]
    assert create["required"] == ["topic"], "create request shape"
    join = spec["paths"]["/v2/rooms/{id}/join"]["post"]["responses"]["201"]["content"]["application/json"]["schema"]
    assert join["$ref"].endswith("/JoinResult"), "join response shape"
    assert spec["paths"]["/v2/rooms/{id}/session"]["delete"]["responses"]["204"], "leave response"
    for ref in refs(spec):
        assert ref.startswith("#/components/"), "external ref: " + ref
        target = spec
        for part in ref[2:].split("/"):
            assert part in target, "dangling ref: " + ref
            target = target[part]
    print("openapi ok:", len(paths), "paths")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("contract check failed:", exc, file=sys.stderr)
        sys.exit(1)
