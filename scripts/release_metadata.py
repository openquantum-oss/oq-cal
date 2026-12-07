#!/usr/bin/env python3
"""Check that the oq-cal libraries share one release version, and print its notes.

The staging Release workflow runs ``check`` before it builds. ``notes`` prints
the changelog section for that version, which becomes the GitHub release body.
"""

from __future__ import annotations

import json
import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

VERSION_IN_PROSE = re.compile(r"\*\*Version (\d+\.\d+\.\d+)\.\*\*")
INIT_VERSION = re.compile(r'^__version__ = "([^"]+)"', re.M)
CHANGELOG_SECTION = re.compile(
    r"^## (?P<version>[^\n]+)\n(?P<body>.*?)(?=^## |\Z)",
    re.M | re.S,
)

# Prose that states the library version. The spec header inside a document is a
# different number and is not checked here.
VERSION_PROSE = (
    "README.md",
    "typescript/README.md",
    "docs/typescript.md",
)


def package_versions() -> dict[str, str]:
    pyproject = tomllib.loads((ROOT / "python/pyproject.toml").read_text(encoding="utf-8"))
    init_text = (ROOT / "python/src/oq_cal/__init__.py").read_text(encoding="utf-8")
    init_match = INIT_VERSION.search(init_text)
    package = json.loads((ROOT / "typescript/package.json").read_text(encoding="utf-8"))
    lock = json.loads((ROOT / "typescript/package-lock.json").read_text(encoding="utf-8"))
    return {
        "python/pyproject.toml": pyproject["project"]["version"],
        "python/src/oq_cal/__init__.py": init_match.group(1) if init_match else "",
        "typescript/package.json": package["version"],
        "typescript/package-lock.json": lock["version"],
        "typescript/package-lock.json#packages": lock["packages"][""]["version"],
    }


def prose_versions() -> dict[str, str]:
    found: dict[str, str] = {}
    for rel in VERSION_PROSE:
        match = VERSION_IN_PROSE.search((ROOT / rel).read_text(encoding="utf-8"))
        found[rel] = match.group(1) if match else ""
    return found


def changelog_body(version: str) -> str:
    text = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
    for match in CHANGELOG_SECTION.finditer(text):
        if match.group("version").strip() == version:
            return match.group("body").strip()
    raise SystemExit(f"CHANGELOG.md has no ## {version} section")


def version() -> str:
    packages = package_versions()
    expected = packages["python/pyproject.toml"]
    problems: list[str] = []
    if "dev" in expected:
        problems.append(f"{expected} is a development version")
    for name, value in {**packages, **prose_versions()}.items():
        if value != expected:
            problems.append(f"{name} is {value!r}, expected {expected!r}")
    try:
        changelog_body(expected)
    except SystemExit as exc:
        problems.append(str(exc))
    if problems:
        raise SystemExit("\n".join(problems))
    return expected


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[1] not in {"check", "notes"}:
        print("usage: release_metadata.py check|notes", file=sys.stderr)
        return 2
    number = version()
    if argv[1] == "check":
        print(number)
        return 0
    print(changelog_body(number))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
