"""Fail if the Git index contains a signing secret. Print paths only."""

import re
import subprocess


PRIVATE_NAME = re.compile(r"(^|/)(?:\.winefox/|update\.pass$)|\.(?:key|p12|pfx|ppk)$", re.I)
PRIVATE_HEADER = (
    r"^[[:space:]]*(-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----"
    r"|PuTTY-User-Key-File-[0-9]+:)"
)


def main():
    names = subprocess.run(["git", "ls-files", "-z"], capture_output=True)
    headers = subprocess.run(
        ["git", "grep", "--cached", "--no-textconv", "-a", "-l", "-z", "-E", "-e", PRIVATE_HEADER, "--"],
        capture_output=True,
    )
    if names.returncode != 0 or headers.returncode not in (0, 1):
        print("Could not scan the Git index for signing secrets.")
        return 2

    paths = {path for path in headers.stdout.split(b"\0") if path}
    paths.update(
        path for path in names.stdout.split(b"\0")
        if PRIVATE_NAME.search(path.decode("utf-8", errors="replace"))
    )
    for path in sorted(paths):
        print(f"Private key or passphrase in the Git index: {ascii(path.decode('utf-8', errors='replace'))}")
    if not paths:
        print("Git index contains no recognized private keys or signing passphrases.")
    return 1 if paths else 0


if __name__ == "__main__":
    raise SystemExit(main())
