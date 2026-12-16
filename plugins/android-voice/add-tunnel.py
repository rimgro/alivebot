#!/usr/bin/env python3
"""Idempotently add/update the alive-voice rathole service in a TOML config.

Usage:
    printf '%s' "$TOKEN" | add-tunnel.py client /path/to/client.toml
    printf '%s' "$TOKEN" | add-tunnel.py server /path/to/server.toml

client: [client.services.alive-voice] token=..., local_addr="127.0.0.1:4338"
server: [server.services.alive-voice] token=..., bind_addr="127.0.0.1:14338"

The existing file is validated with tomllib before and after the change.
On change, the original is backed up to "<path>.bak" and the new content
is installed atomically (tempfile in the same directory + os.replace),
preserving the original file's mode and owner.
"""

import argparse
import json
import os
import re
import stat
import sys
import tempfile
import tomllib
from pathlib import Path

SERVICE = "alive-voice"
ADDR = {"client": "127.0.0.1:4338", "server": "127.0.0.1:14338"}
ADDR_KEY = {"client": "local_addr", "server": "bind_addr"}
HEADER_RE = re.compile(r"^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$")


def fail(message: str) -> None:
    print(f"error: {message}", file=sys.stderr)
    sys.exit(1)


def key_re(name: str) -> re.Pattern[str]:
    return re.compile(
        r"^([ \t]*)(?:\"" + name + r'"|\'' + name + r"\'|" + name + r")\s*=.*$"
    )


def header_parts(line: str) -> list[str] | None:
    match = HEADER_RE.match(line)
    if not match:
        return None
    return [part.strip().strip("\"'") for part in match.group(1).split(".")]


def get_service(data: dict, role: str) -> dict | None:
    node: object = data
    for part in (role, "services", SERVICE):
        if not isinstance(node, dict):
            fail(f"unsupported TOML layout: [{part}] parent is not a table")
        if part not in node:
            return None
        node = node[part]
    if not isinstance(node, dict):
        fail(f"unsupported TOML layout: service {SERVICE!r} is not a table")
    return node


def fsync_dir(directory: Path) -> None:
    try:
        fd = os.open(directory, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def atomic_write(path: Path, data: bytes, mode: int, uid: int, gid: int) -> None:
    fd, tmp_name = tempfile.mkstemp(
        dir=path.parent, prefix=f".{path.name}.", suffix=".tmp"
    )
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.chown(tmp, uid, gid)
        except PermissionError:
            if (uid, gid) != (os.geteuid(), os.getegid()):
                raise
        os.chmod(tmp, mode)
        os.replace(tmp, path)
        fsync_dir(path.parent)
    finally:
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass


def line_ending(line: str) -> str:
    if line.endswith("\r\n"):
        return "\r\n"
    if line.endswith(("\n", "\r")):
        return line[-1]
    return ""


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("role", choices=("client", "server"))
    parser.add_argument("path", type=Path)
    args = parser.parse_args()

    token = sys.stdin.read().strip()
    if not token:
        fail("empty token on stdin")
    if any(char.isspace() for char in token):
        fail("token on stdin must be a single whitespace-free value")

    path = args.path.resolve() if args.path.is_symlink() else args.path
    if not path.is_file():
        fail(f"file does not exist: {args.path}")

    original_bytes = path.read_bytes()
    try:
        original_text = original_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        fail(f"file is not valid UTF-8: {exc}")
    try:
        data = tomllib.loads(original_text)
    except tomllib.TOMLDecodeError as exc:
        fail(f"invalid TOML before the change: {exc}")

    addr_key = ADDR_KEY[args.role]
    addr = ADDR[args.role]
    desired = {"token": token, addr_key: addr}
    wanted_header = [args.role, "services", SERVICE]

    service = get_service(data, args.role)
    if service is not None and all(service.get(k) == v for k, v in desired.items()):
        return  # already up to date: no write, no backup

    newline = "\r\n" if "\r\n" in original_text else "\n"
    lines = original_text.splitlines(True)

    section_idx: int | None = None
    next_header_idx = len(lines)
    for index, line in enumerate(lines):
        if section_idx is None:
            if header_parts(line) == wanted_header:
                section_idx = index
        elif header_parts(line) is not None:
            next_header_idx = index
            break

    if section_idx is None:
        if service is not None:
            fail(
                f"service {SERVICE!r} exists but not as a "
                f"[{args.role}.services.{SERVICE}] section; unsupported layout"
            )
        new_lines = list(lines)
        if new_lines and not line_ending(new_lines[-1]):
            new_lines[-1] += newline
        if new_lines and new_lines[-1].strip():
            new_lines.append(newline)
        new_lines.append(f"[{args.role}.services.{SERVICE}]{newline}")
        for key, value in desired.items():
            new_lines.append(f"{key} = {json.dumps(value, ensure_ascii=False)}{newline}")
    else:
        token_idx: int | None = None
        addr_idx: int | None = None
        for index in range(section_idx + 1, next_header_idx):
            if token_idx is None and key_re("token").match(lines[index]):
                token_idx = index
            elif addr_idx is None and key_re(addr_key).match(lines[index]):
                addr_idx = index

        new_lines = list(lines)
        for index, key in ((token_idx, "token"), (addr_idx, addr_key)):
            if index is not None:
                indent = key_re(key).match(lines[index]).group(1)  # type: ignore[union-attr]
                value = json.dumps(desired[key], ensure_ascii=False)
                new_lines[index] = f"{indent}{key} = {value}{line_ending(lines[index])}"
        missing = [
            (key, desired[key])
            for key, index in (("token", token_idx), (addr_key, addr_idx))
            if index is None
        ]
        for offset, (key, value) in enumerate(missing):
            rendered = f"{key} = {json.dumps(value, ensure_ascii=False)}{newline}"
            new_lines.insert(section_idx + 1 + offset, rendered)

    new_text = "".join(new_lines)
    try:
        new_data = tomllib.loads(new_text)
    except tomllib.TOMLDecodeError as exc:
        fail(f"invalid TOML after the change (not saved): {exc}")
    new_service = get_service(new_data, args.role)
    if new_service is None or any(
        new_service.get(k) != v for k, v in desired.items()
    ):
        fail("verification failed: service values do not match (not saved)")

    file_stat = path.stat()
    mode = stat.S_IMODE(file_stat.st_mode)
    uid, gid = file_stat.st_uid, file_stat.st_gid

    backup = path.with_name(path.name + ".bak")
    atomic_write(backup, original_bytes, mode, uid, gid)
    atomic_write(path, new_text.encode("utf-8"), mode, uid, gid)

    try:
        tomllib.loads(path.read_bytes().decode("utf-8"))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError) as exc:
        atomic_write(path, original_bytes, mode, uid, gid)
        fail(f"invalid TOML after saving, original restored from backup: {exc}")


if __name__ == "__main__":
    main()
