"""Client for the RigOps tracker API."""

from __future__ import annotations

import hashlib
import hmac
import json
import urllib.error
import urllib.request
from typing import Any


class TrackerError(RuntimeError):
    pass


def _post(url: str, body: bytes, headers: dict[str, str]) -> dict[str, Any]:
    if not url.startswith(("http://", "https://")):
        raise TrackerError("the tracker URL must start with http:// or https://")
    request = urllib.request.Request(
        url, data=body, headers={"content-type": "application/json", **headers}, method="POST"
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            result: dict[str, Any] = json.load(response)
            return result
    except urllib.error.HTTPError as error:
        try:
            reason = json.load(error).get("error")
        except ValueError:
            reason = error.reason
        raise TrackerError(f"tracker refused ({error.code}): {reason}") from error
    except urllib.error.URLError as error:
        raise TrackerError(f"tracker unreachable: {error.reason}") from error


def upload(base_url: str, token: str, kind: str, document: dict[str, Any]) -> bool:
    """Returns False if the same artifact was already there."""
    url = f"{base_url.rstrip('/')}/api/{kind}"
    result = _post(url, json.dumps(document).encode(), {"authorization": f"Bearer {token}"})
    return bool(result["created"])


def send_signed(base_url: str, secret: str, path: str, document: dict[str, Any]) -> None:
    body = json.dumps(document).encode()
    signature = "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    _post(f"{base_url.rstrip('/')}{path}", body, {"x-rigops-signature": signature})
