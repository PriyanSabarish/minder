"""Generate a P-256 VAPID keypair and print ready-to-paste backend/.env lines.

Usage (from backend/):
    uv run python scripts/generate_vapid.py
"""

from __future__ import annotations

from cryptography.hazmat.primitives import serialization
from py_vapid import Vapid, b64urlencode

DEFAULT_VAPID_CLAIMS_SUB = "mailto:minder@local.dev"


def generate_vapid_keypair(
    claims_sub: str = DEFAULT_VAPID_CLAIMS_SUB,
) -> tuple[str, str, str]:
    """Return (public_key_b64url, private_key_b64url, claims_sub).

    - public_key_b64url: unpadded URL-safe base64 of the 65-byte uncompressed P-256 point (0x04 || X || Y)
      required by iOS Safari / PushManager.subscribe(applicationServerKey).
    - private_key_b64url: unpadded URL-safe base64 of the 32-byte raw P-256 private scalar
      accepted directly by py_vapid.Vapid.from_string(...) and pywebpush.webpush(...).
    """
    vapid = Vapid()
    vapid.generate_keys()
    raw_private = vapid.private_key.private_numbers().private_value.to_bytes(32, "big")
    raw_public = vapid.public_key.public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    return b64urlencode(raw_public), b64urlencode(raw_private), claims_sub


def format_env_lines(
    public_key: str,
    private_key: str,
    claims_sub: str = DEFAULT_VAPID_CLAIMS_SUB,
) -> str:
    return (
        f"VAPID_PUBLIC_KEY={public_key}\n"
        f"VAPID_PRIVATE_KEY={private_key}\n"
        f"VAPID_CLAIMS_SUB={claims_sub}\n"
    )


def main() -> None:
    public_key, private_key, claims_sub = generate_vapid_keypair()
    print(format_env_lines(public_key, private_key, claims_sub), end="")


if __name__ == "__main__":
    main()
