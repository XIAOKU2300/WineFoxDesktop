# -*- coding: utf-8 -*-
"""生成 WineFox 更新签名密钥对到指定目录，默认目录为 ~/.winefox。"""

import argparse
import base64
import os
import pathlib
import secrets

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519


def gen(key_dir: pathlib.Path) -> None:
    key_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    key_path = key_dir / "update.key"
    pass_path = key_dir / "update.pass"
    pub_path = key_dir / "update.pub.b64"
    for target in (key_path, pass_path, pub_path):
        if target.exists() or target.is_symlink():
            raise SystemExit(f"已有 {target.name}，请指定一个新的密钥目录。")

    key = ed25519.Ed25519PrivateKey.generate()
    pub_raw = key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    assert len(pub_raw) == 32

    passphrase = secrets.token_urlsafe(18)
    priv = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.OpenSSH,
        serialization.BestAvailableEncryption(passphrase.encode()),
    )

    # Exclusive creation also protects against a second generator using the same path.
    for target, body in (
        (key_path, priv),
        (pass_path, passphrase.encode("ascii")),
        (pub_path, base64.b64encode(pub_raw)),
    ):
        with os.fdopen(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as output:
            output.write(body)

    print(f"私钥写入：{key_path}")
    print(f"口令写入：{pass_path}")
    print(f"公钥写入：{pub_path}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--key-dir", type=pathlib.Path, default=pathlib.Path.home() / ".winefox")
    args = parser.parse_args()
    try:
        gen(args.key_dir.expanduser())
    except OSError as exc:
        raise SystemExit(f"无法创建签名材料（{type(exc).__name__}），请检查目录权限。") from None
