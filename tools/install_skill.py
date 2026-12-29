#!/usr/bin/env python3
"""Install the portable MLView skill into a workspace."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path, PurePosixPath

try:
    from tools.package_skill import bundle_identity, canonical_files, is_link, portable
except ModuleNotFoundError:  # Direct invocation from outside the checkout.
    from package_skill import bundle_identity, canonical_files, is_link, portable

SOURCE = Path(__file__).resolve().parents[1] / "skills" / "mlview"
SKILL_LOCATIONS = (Path(".agents/skills/mlview"), Path(".claude/skills/mlview"))
# Written after every install: the exact files and bytes MLView put there, so a later install
# can tell unmodified files (replaced, or deleted when the skill stops shipping them) from
# local edits. The leading dot keeps it out of the portable payload and the bundle identity.
MANIFEST_NAME = ".mlview-install.json"
MANIFEST_FORMAT = 1
DIGEST_RE = re.compile(r"[0-9a-f]{64}")
LINK_REMEDIATION = "{path} is a symbolic link; MLView installs only real directories. Remove the link (not its target), then run install_skill.py."


def _inside(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _safe_relative(value: object) -> bool:
    """A slash-separated relative path that stays inside the install directory."""
    return (isinstance(value, str) and bool(value) and "\\" not in value and "\0" not in value
            and not value.startswith("/")
            and all(part not in {"", ".", ".."} and not re.match(r"[A-Za-z]:", part) for part in value.split("/")))


def _checked_child(target: Path, resolved_target: Path, rel: str) -> Path:
    """Verify no link lies along target/rel and the destination stays inside resolved_target."""
    parts = rel.split("/")
    for index in range(len(parts)):
        lexical = target / "/".join(parts[:index + 1])
        if is_link(lexical):
            raise ValueError("destination tree must not contain symlinks")
    dest = target / rel
    if not _inside(dest.parent.resolve(strict=False), resolved_target):
        raise ValueError("destination resolves outside the workspace")
    if dest.exists() and not _inside(dest.resolve(strict=False), resolved_target):
        raise ValueError("destination resolves outside the workspace")
    return dest


def _read_manifest(target: Path) -> dict[str, str] | None:
    """The {path: sha256} recorded by the last MLView install, or None when it is absent or unusable.

    An unreadable, malformed or unsafe manifest is ignored as a whole, so every differing file is
    then treated as a local edit: the cautious reading."""
    path = target / MANIFEST_NAME
    if is_link(path) or not path.is_file():
        return None
    try:
        value = json.loads(path.read_bytes().decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError, RecursionError):
        return None
    files = value.get("files") if isinstance(value, dict) and value.get("format") == MANIFEST_FORMAT else None
    if not isinstance(files, dict):
        return None
    for key, digest in files.items():
        if not (_safe_relative(key) and portable(key) and isinstance(digest, str) and DIGEST_RE.fullmatch(digest)):
            return None
    return dict(files)


def _write_file(path: Path, data: bytes, mode_from: Path | None = None) -> None:
    """Replace path atomically: a temporary file in the same directory, then os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".mlview-tmp", dir=path.parent)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        if mode_from is not None:
            shutil.copymode(mode_from, temporary)
        else:
            mask = os.umask(0)
            os.umask(mask)
            os.chmod(temporary, 0o666 & ~mask)
        os.replace(temporary, path)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def _remove_empty_parents(path: Path, stop: Path) -> None:
    parent = path.parent
    while parent != stop and _inside(parent, stop):
        try:
            parent.rmdir()
        except OSError:
            return
        parent = parent.parent


def install(workspace: Path, destination: str = ".agents/skills/mlview", *, force: bool = False,
            source: Path | None = None) -> Path:
    """Install or upgrade the skill; returns the workspace-relative destination.

    ``source`` is the skill directory to install (default: this checkout's skills/mlview).

    A file MLView installed earlier (listed in the destination's .mlview-install.json with the
    bytes it still has) is replaced, and deleted when the new skill no longer ships it. A file
    whose bytes differ from both the recorded and the new canonical bytes is a local edit and is
    replaced (or deleted, when the new skill does not ship it) only with ``force``. Without a
    manifest every differing skill file counts as a local edit. Files MLView never installed are
    always refused and never deleted; editor and OS files (package_skill.portable) are left alone.
    """
    root = workspace.resolve(strict=True)
    if not _safe_relative(destination):
        raise ValueError("destination must be a slash-separated relative path within the workspace")
    parts = destination.split("/")
    relative = Path(destination)
    skill = Path(source) if source is not None else SOURCE
    payload = canonical_files(skill)
    target = root / destination
    for index in range(len(parts)):
        lexical = root / "/".join(parts[:index + 1])
        if is_link(lexical):
            if lexical == target:
                raise ValueError("destination must not be a symlink")
            raise ValueError(f"destination ancestor {lexical.relative_to(root).as_posix()} must not be a symlink")
    resolved_parent = target.parent.resolve(strict=False)
    if not _inside(resolved_parent, root):
        raise ValueError("destination resolves outside the workspace")
    resolved_target = target.resolve(strict=False)
    if not _inside(resolved_target, root):
        raise ValueError("destination resolves outside the workspace")
    resolved_source = skill.resolve()
    if _inside(resolved_target, resolved_source) or _inside(resolved_source, resolved_target):
        raise ValueError("destination must not contain or be contained by the source skill")
    if target.exists() and not target.is_dir():
        raise ValueError("destination exists and is not a directory")
    existing: dict[str, Path] = {}
    if target.exists():
        for folder, folders, names in os.walk(target):
            folder_path = Path(folder)
            for name in folders:
                if is_link(folder_path / name):
                    raise ValueError("destination tree must not contain symlinks")
            for name in names:
                path = folder_path / name
                if is_link(path):
                    raise ValueError("destination tree must not contain symlinks")
                rel = path.relative_to(target).as_posix()
                if path.is_file() and portable(rel):
                    existing[rel] = path
    recorded = _read_manifest(target) if target.exists() else None
    owned = set(payload) | set(recorded or {})
    unowned = sorted(set(existing) - owned)
    if unowned:
        raise ValueError(f"destination contains files not owned by the MLView skill: {', '.join(unowned)}. Move them elsewhere; the installer never replaces or deletes them.")
    current = {rel: path.read_bytes() for rel, path in existing.items()}
    edited = sorted(rel for rel, data in current.items()
                    if data != payload.get(rel) and (recorded is None or recorded.get(rel) != _sha256(data)))
    if edited and not force:
        raise ValueError(f"destination has local edits: {', '.join(edited)}. Back them up and rerun with --force to replace them.")
    # Delete obsolete paths before writing new payload files so case-only renames on
    # case-insensitive file systems and file/directory replacements succeed cleanly.
    for rel in sorted(set(existing) - set(payload)):
        path = _checked_child(target, resolved_target, rel)
        path.unlink()
        _remove_empty_parents(path, target)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.mkdir(exist_ok=True)
    resolved_target = target.resolve(strict=True)
    if is_link(target) or not _inside(resolved_target, root):
        raise ValueError("destination resolves outside the workspace")
    for rel, data in sorted(payload.items()):
        dest = _checked_child(target, resolved_target, rel)
        if dest.exists() and dest.is_dir():
            dest.rmdir()
        if current.get(rel) != data or not dest.is_file():
            _write_file(dest, data, mode_from=skill / rel)
    manifest_path = _checked_child(target, resolved_target, MANIFEST_NAME)
    manifest = {"format": MANIFEST_FORMAT, "files": {rel: _sha256(data) for rel, data in sorted(payload.items())}}
    _write_file(manifest_path, (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("utf-8"))
    return relative


def _has_link_segment(base: Path, rel_name: str) -> bool:
    cur = base
    for part in PurePosixPath(rel_name).parts:
        cur = cur / part
        if is_link(cur):
            return True
    return False


def doctor(workspace: Path, *, source: Path | None = None) -> tuple[dict[str, object], bool]:
    """Inspect the two documented skill locations without executing or modifying files. ``source``
    is the skill directory the installed copy is compared with (default: this checkout's)."""
    root = workspace.resolve(strict=True)
    locations: list[dict[str, object]] = []
    installed = 0
    healthy = True
    links: list[str] = []
    expected = canonical_files(Path(source) if source is not None else SOURCE)
    expected_identity = bundle_identity(expected)
    for relative in SKILL_LOCATIONS:
        target = root / relative
        # A symbolic link or junction at the location (or on the way to it) is present but never read.
        present = is_link(target) or target.is_dir()
        lexical = root
        linked: str | None = None
        for part in relative.parts:
            lexical /= part
            if is_link(lexical):
                linked = lexical.relative_to(root).as_posix()
                break
        unsafe_ancestor = linked is not None
        if present and not unsafe_ancestor:
            try:
                unsafe_ancestor = not _inside(target.resolve(strict=True), root)
            except OSError:
                unsafe_ancestor = True
        tree_link: str | None = None
        if present and not unsafe_ancestor:
            for folder, folders, names in os.walk(target):
                folder_path = Path(folder)
                linked_entry = next(
                    (folder_path / name for name in sorted(folders) + sorted(names) if is_link(folder_path / name)),
                    None,
                )
                if linked_entry is not None:
                    tree_link = linked_entry.relative_to(root).as_posix()
                    break
                folders[:] = [name for name in folders if not is_link(folder_path / name)]
        unsafe_tree = tree_link is not None
        unsafe = unsafe_ancestor or unsafe_tree
        # Do not read through unsafe ancestors or any linked subtree.
        actual = canonical_files(target) if present and not unsafe else {}
        if not present:
            missing = []
        elif not unsafe:
            missing = sorted(set(expected) - set(actual))
        else:
            missing = sorted(
                name for name in expected
                if unsafe_ancestor or _has_link_segment(target, name) or not (target / name).is_file()
            )
        changed = sorted(name for name in set(expected) & set(actual) if expected[name] != actual[name])
        unexpected = sorted(set(actual) - set(expected))
        identity = bundle_identity(actual) if present and not unsafe else None
        matches_canonical = present and not unsafe and actual == expected
        installed += int(present)
        healthy = healthy and not missing and not changed and not unexpected and not unsafe and (not present or matches_canonical)
        symlinked = present and linked is not None
        if linked is not None:
            links.append(LINK_REMEDIATION.format(path=linked))
        elif tree_link is not None:
            links.append(LINK_REMEDIATION.format(path=tree_link))
        locations.append({"path": relative.as_posix(), "present": present, "symlinked": symlinked, "missing": missing,
                          "changed": changed, "unexpected": unexpected,
                          "identity": identity, "matchesCanonical": matches_canonical,
                          "unsafeSymlinks": unsafe})
    collision = installed > 1
    result: dict[str, object] = {
        "ok": sys.version_info >= (3, 10) and healthy and installed == 1,
        "python": {"version": ".".join(str(part) for part in sys.version_info[:3]), "supported": sys.version_info >= (3, 10), "minimum": "3.10"},
        "locations": locations,
        "canonicalIdentity": expected_identity,
        "collision": collision,
        "remediation": links or (
            ["Choose one host layout; remove the duplicate only after preserving any local edits."] if collision else
            ["Install the skill into the workspace for the intended host."] if installed == 0 else
            ["Compare missing/changed/unexpected files with the canonical bundle; preserve local edits before reinstalling (install_skill.py replaces edited files only with --force)."] if not healthy else []
        ),
        "limitations": ["Filesystem checks cannot certify that an assistant discovers the skill.", "Filesystem checks cannot certify the MLView extension UI."],
    }
    return result, bool(result["ok"])


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workspace", nargs="?", default=".")
    parser.add_argument("--destination", default=".agents/skills/mlview")
    parser.add_argument("--doctor", action="store_true", help="inspect documented workspace skill locations without writing")
    parser.add_argument("--force", action="store_true", help="replace skill files that have local edits, or delete them when the skill no longer ships them; back them up first")
    args = parser.parse_args()
    try:
        if args.doctor:
            result, ok = doctor(Path(args.workspace))
            print(json.dumps(result, indent=2, sort_keys=True))
            return 0 if ok else 1
        target = install(Path(args.workspace), args.destination, force=args.force)
    except (OSError, ValueError) as exc:
        parser.error(str(exc))
    print(target.as_posix())
    return 0


if __name__ == "__main__": raise SystemExit(main())
