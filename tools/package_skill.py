#!/usr/bin/env python3
"""Build a standalone workspace skill ZIP; no MLView checkout needed after extraction."""
from __future__ import annotations

import argparse
import hashlib
import os
import stat
from pathlib import Path, PurePath, PurePosixPath
from zipfile import ZIP_STORED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
# Never part of the distributed skill: the skill's own tests, bytecode caches, and the editor
# and OS files that .gitignore hides from Git and CI.
SKIP_PARTS = {"tests", "__pycache__"}
SKIP_NAMES = {"thumbs.db", "desktop.ini"}
SKIP_SUFFIXES = ("~", ".swp", ".swo", ".pyc")


def portable(relative: str | PurePath) -> bool:
    """True when a skill-relative path belongs to the portable payload.

    False for a path with a ``tests`` or ``__pycache__`` component, a component that starts with
    ``.`` (``.DS_Store``, AppleDouble ``._*``, ``.git``, the installer's ``.mlview-install.json``),
    a component ending in ``~``, ``.swp``, ``.swo`` or ``.pyc``, or a ``Thumbs.db`` or
    ``desktop.ini`` component. The packager, the plugin sync and the installer share this one
    rule. A string is a POSIX path.
    """
    parts = PurePosixPath(relative).parts if isinstance(relative, str) else PurePath(relative).parts
    if not parts:
        return False
    for part in parts:
        folded = part.lower()
        if part in SKIP_PARTS or part.startswith(".") or folded in SKIP_NAMES or folded.endswith(SKIP_SUFFIXES):
            return False
    return True


def is_link(path: Path) -> bool:
    """True for a symbolic link or a Windows NTFS directory junction."""
    try:
        if path.is_symlink():
            return True
        if hasattr(path, "is_junction") and path.is_junction():
            return True
        if os.name == "nt":
            st = os.lstat(path)
            tag = getattr(st, "st_reparse_tag", 0)
            return tag != 0 and tag in (
                getattr(stat, "IO_REPARSE_TAG_SYMLINK", 0xA000000C),
                getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003),
            )
    except OSError:
        return False
    return False


def canonical_files(source: Path | None = None) -> dict[str, bytes]:
    """Return the exact portable skill payload, keyed by POSIX relative path."""
    source = source or ROOT / "skills/mlview"
    payload: dict[str, bytes] = {}
    for folder, folders, names in os.walk(source):
        folder_path = Path(folder)
        folders.sort()
        kept: list[str] = []
        for name in folders:
            child = folder_path / name
            relative = child.relative_to(source)
            if not portable(relative):
                continue
            # Reject portable directory symlinks and junctions before descending.
            if is_link(child):
                raise ValueError(f"canonical skill must not contain symlinks: {relative.as_posix()}")
            kept.append(name)
        folders[:] = kept
        for name in sorted(names):
            child = folder_path / name
            relative = child.relative_to(source)
            if not portable(relative):
                continue
            # Following a repository symlink or junction here could silently package
            # arbitrary bytes from outside the canonical skill directory.
            if is_link(child):
                raise ValueError(f"canonical skill must not contain symlinks: {relative.as_posix()}")
            if child.is_file():
                payload[relative.as_posix()] = child.read_bytes()
    return dict(sorted(payload.items()))


def bundle_identity(payload: dict[str, bytes]) -> dict:
    """Identify every distributed file; the digest covers path, NUL, bytes, NUL per file, in path order."""
    digest = hashlib.sha256()
    files = []
    for relative, contents in sorted(payload.items()):
        digest.update(relative.encode("utf-8") + b"\0" + contents + b"\0")
        files.append({"path": relative, "sha256": hashlib.sha256(contents).hexdigest(), "bytes": len(contents)})
    return {"algorithm": "sha256-sorted-path-nul-bytes-nul", "sha256": digest.hexdigest(), "files": files}


def package(output: Path, host: str) -> int:
    prefix = ".claude/skills/mlview" if host == "claude-code" else ".agents/skills/mlview"
    payload = canonical_files()
    output.parent.mkdir(parents=True, exist_ok=True)
    # Store rather than deflate: the small text payload stays byte-reproducible
    # across platforms without depending on the runner's zlib implementation.
    with ZipFile(output, "w", ZIP_STORED) as archive:
        for relative, contents in payload.items():
            info = ZipInfo(f"{prefix}/{relative}", date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = ZIP_STORED
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, contents)
    return len(payload)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", choices=("shared", "claude-code"), default="shared")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    output = args.output or ROOT / ".mlview/dist" / f"mlview-skill-{args.host}.zip"
    count = package(output, args.host)
    print(f"Packaged {count} files: {output}")


if __name__ == "__main__":
    main()
