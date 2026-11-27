import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
CHECK = ROOT / "packaging" / "updater" / "check_private_keys.py"


def git(root, *args):
    subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True)


def check(root):
    return subprocess.run(
        [sys.executable, str(CHECK)],
        cwd=root,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )


def test_key_guard_checks_index_without_echoing_secret_bytes(tmp_path):
    git(tmp_path, "init", "-q")
    (tmp_path / "pubkey.b64").write_text("public-key-fixture\n", encoding="ascii")
    git(tmp_path, "add", "pubkey.b64")
    assert check(tmp_path).returncode == 0

    (tmp_path / "renamed.txt").write_text(
        "-----BEGIN OPENSSH PRIVATE KEY-----\nnever-print-this-fixture\n",
        encoding="ascii",
    )
    (tmp_path / "update.pass").write_text("another-secret-fixture\n", encoding="ascii")
    git(tmp_path, "add", "renamed.txt", "update.pass")
    (tmp_path / "renamed.txt").write_text("clean worktree copy\n", encoding="ascii")

    result = check(tmp_path)
    assert result.returncode == 1
    assert "renamed.txt" in result.stdout
    assert "update.pass" in result.stdout
    assert "never-print-this-fixture" not in result.stdout + result.stderr
    assert "another-secret-fixture" not in result.stdout + result.stderr
