import hashlib
import importlib.util
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path, PurePosixPath, PureWindowsPath
from unittest import mock

HELPER = Path(__file__).parents[1] / "scripts" / "artifact.py"
SPEC = importlib.util.spec_from_file_location("mlview_artifact", HELPER)
artifact = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(artifact)


def document(file="train.py", quote="def train():", **evidence_extra):
    evidence = {"id": "ev", "file": file, "line": 1, "endLine": 1, "quote": quote, **evidence_extra}
    return {
        "workflowVersion": "1.0", "title": "Training",
        "producer": {"kind": "host-llm", "host": "codex"},
        "revision": {"id": "r1"},
        "request": {"question": "Explain training", "scope": "train.py"},
        "phases": [{"id": "p", "label": "Train"}],
        "nodes": [{"id": "n", "label": "Train", "phase": "p", "basis": "observed", "evidence": ["ev"]}],
        "edges": [], "findings": [], "evidence": [evidence],
        "coverage": {"status": "scoped", "summary": "Inspected entrypoint", "inspectedFiles": [file], "limitations": []},
    }


class ArtifactTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        (self.root / "train.py").write_text("def train():\n    pass\n", encoding="utf-8")

    def tearDown(self): self.temp.cleanup()

    def validate(self, doc): return artifact.validate(doc, self.root)[0]

    def test_valid_document_and_semantic_edge_cycle(self):
        doc = document()
        doc["nodes"].append({"id": "n2", "label": "Repeat", "phase": "p", "basis": "inferred", "evidence": ["ev"]})
        doc["edges"] = [
            {"id": "e1", "source": "n", "target": "n2", "label": "next", "basis": "observed", "evidence": ["ev"]},
            {"id": "e2", "source": "n2", "target": "n", "label": "loop", "basis": "inferred", "evidence": ["ev"]},
        ]
        self.assertEqual([], self.validate(doc))

    def test_quote_range_and_utf8(self):
        (self.root / "train.py").write_bytes("café\r\nnext\r\n".encode())
        doc = document(quote="café\nnext")
        doc["evidence"][0]["endLine"] = 2
        self.assertEqual([], self.validate(doc))
        doc["evidence"][0]["quote"] = "wrong"
        self.assertIn("quote_mismatch", {e["code"] for e in self.validate(doc)})

    def test_notebook_cell_anchor(self):
        notebook = {"cells": [{"cell_type": "code", "source": ["x = 1\n", "train(x)"]}], "nbformat": 4, "nbformat_minor": 5, "metadata": {}}
        (self.root / "model.ipynb").write_text(json.dumps(notebook), encoding="utf-8")
        self.assertEqual([], self.validate(document("model.ipynb", "train(x)", cell=0) | {"evidence": [{"id": "ev", "file": "model.ipynb", "cell": 0, "line": 2, "endLine": 2, "quote": "train(x)"}]}))

    def test_parent_cycle_is_rejected_but_conceptual_parent_is_allowed(self):
        doc = document()
        doc["nodes"] = [
            {"id": "a", "label": "A", "phase": "p", "parent": "b", "basis": "observed", "evidence": []},
            {"id": "b", "label": "B", "phase": "p", "parent": "a", "basis": "observed", "evidence": []},
        ]
        self.assertIn("parent_cycle", {e["code"] for e in self.validate(doc)})

    def test_revision_cannot_parent_itself(self):
        doc = document()
        doc["revision"]["parent"] = doc["revision"]["id"]
        self.assertIn("revision", {error["code"] for error in self.validate(doc)})

    def test_symlink_escape_is_rejected(self):
        outside = Path(self.temp.name).parent / (self.root.name + "-outside.txt")
        outside.write_text("secret\n", encoding="utf-8")
        try:
            (self.root / "link.py").symlink_to(outside)
            errors = self.validate(document("link.py", "secret"))
            self.assertIn("path_outside_workspace", {e["code"] for e in errors})
        finally: outside.unlink()

    def test_paths_reject_ambiguous_segments(self):
        for path in ("./train.py", "folder//train.py"):
            with self.subTest(path=path):
                errors = self.validate(document(path, "def train():"))
                self.assertIn("path_outside_workspace", {error["code"] for error in errors})

    def run_cli(self, command, doc, output="workflow.mlview.json"):
        draft = self.root / "draft.json"; draft.write_text(json.dumps(doc), encoding="utf-8")
        return subprocess.run([sys.executable, str(HELPER), command, str(draft), "--workspace", str(self.root), "--output", output], text=True, capture_output=True)

    def run_upsert(self, doc, collection, record, draft_name="draft.json"):
        draft = self.root / draft_name; draft.write_text(json.dumps(doc), encoding="utf-8")
        record_path = self.root / "record.json"; record_path.write_text(json.dumps(record), encoding="utf-8")
        result = subprocess.run([
            sys.executable, str(HELPER), "upsert", draft_name, "--workspace", str(self.root),
            "--collection", collection, "--record", str(record_path),
        ], text=True, capture_output=True)
        return result, draft

    def test_publish_revision_guard_and_no_absolute_output(self):
        first = self.run_cli("publish", document())
        self.assertEqual(0, first.returncode, first.stdout)
        response = json.loads(first.stdout)
        self.assertEqual("workflow.mlview.json", response["output"])
        self.assertNotIn(str(self.root), first.stdout)
        stale = document(); stale["revision"] = {"id": "r2", "parent": "wrong"}
        result = self.run_cli("publish", stale)
        self.assertEqual("revision_conflict", json.loads(result.stdout)["errors"][0]["code"])
        self.assertEqual("r1", json.loads((self.root / "workflow.mlview.json").read_text())["revision"]["id"])

    def test_stale_draft_fingerprint_is_rejected(self):
        doc = document(); doc["verification"] = {"files": {"train.py": "0" * 64}, "publishedAt": "2020-01-01T00:00:00Z"}
        result = self.run_cli("publish", doc)
        self.assertNotEqual(0, result.returncode)
        stale = [e for e in json.loads(result.stdout)["errors"] if e["code"] == "stale_source"]
        self.assertEqual(1, len(stale), result.stdout)
        self.assertEqual("train.py", stale[0]["file"])
        self.assertEqual("verification.files", stale[0]["path"])
        self.assertIn("delete the draft's verification block", stale[0]["message"])
        self.assertFalse((self.root / "workflow.mlview.json").exists())

    def test_published_at_requires_rfc3339_syntax(self):
        doc = document()
        digest = artifact.validate(doc, self.root)[1]["train.py"]
        for timestamp in ("2026-09-18 12:00:00+00:00", "2026-09-18T12:00:00+01:02:03", "2026-09-18T12:00:00+01:60", "2026-09-18T12:00:00+24:00"):
            with self.subTest(timestamp=timestamp):
                doc["verification"] = {"files": {"train.py": digest}, "publishedAt": timestamp}
                self.assertIn("format", {error["code"] for error in self.validate(doc)})

    def test_output_path_must_use_portable_relative_syntax(self):
        for output in (".", r"nested\workflow.json"):
            with self.subTest(output=output):
                result = self.run_cli("publish", document(), output=output)
                self.assertNotEqual(0, result.returncode)
                self.assertEqual("output_path", json.loads(result.stdout)["errors"][0]["code"])

    def test_publish_rejects_self_parent(self):
        self.assertEqual(0, self.run_cli("publish", document()).returncode)
        changed = document(); changed["revision"]["parent"] = "r1"; changed["title"] = "Changed"
        result = self.run_cli("publish", changed)
        self.assertEqual("revision", json.loads(result.stdout)["errors"][0]["code"])

    def test_parent_revision_id_cannot_be_reused(self):
        self.assertEqual(0, self.run_cli("publish", document()).returncode)
        second = document(); second["revision"] = {"id": "r2", "parent": "r1"}
        self.assertEqual(0, self.run_cli("publish", second).returncode)
        reused = document(); reused["revision"] = {"id": "r1", "parent": "r2"}; reused["title"] = "Different content reusing r1"
        result = self.run_cli("publish", reused)
        self.assertEqual(1, result.returncode)
        error = json.loads(result.stdout)["errors"][0]
        self.assertEqual("revision_id_reused", error["code"])
        self.assertEqual("revision.id", error["path"])
        self.assertEqual("revision ID r1 was already used by this artifact (the published revision's parent); choose a new ID", error["message"])
        self.assertEqual("r2", json.loads((self.root / "workflow.mlview.json").read_text())["revision"]["id"])

    def test_source_edit_during_publish_is_rejected(self):
        draft = self.root / "draft.json"; draft.write_text(json.dumps(document()), encoding="utf-8")
        real_validate = artifact.validate
        calls = 0
        def changing_validate(doc, root, **kwargs):
            nonlocal calls
            calls += 1
            result = real_validate(doc, root, **kwargs)
            if calls == 1:
                (self.root / "train.py").write_text("changed\n", encoding="utf-8")
            return result
        stdout = StringIO()
        with mock.patch.object(artifact, "validate", side_effect=changing_validate), redirect_stdout(stdout):
            code = artifact.main(["publish", str(draft), "--workspace", str(self.root)])
        self.assertEqual(1, code)
        self.assertEqual("source_changed", json.loads(stdout.getvalue())["errors"][0]["code"])
        self.assertFalse((self.root / "workflow.mlview.json").exists())

    def test_malformed_reference_types_are_json_errors_not_crashes(self):
        for field, value in (("id", {}), ("phase", {}), ("parent", []), ("basis", []), ("evidence", [{}])):
            with self.subTest(field=field):
                doc = document(); doc["nodes"][0][field] = value
                self.assertTrue(self.validate(doc))

    def test_hashes_include_inspected_context_without_evidence(self):
        (self.root / "config.yaml").write_text("batch: 8\n", encoding="utf-8")
        doc = document(); doc["coverage"]["inspectedFiles"].append("config.yaml")
        result = self.run_cli("publish", doc)
        self.assertEqual(0, result.returncode, result.stdout)
        files = json.loads((self.root / "workflow.mlview.json").read_text())["verification"]["files"]
        self.assertEqual({"config.yaml", "train.py"}, set(files))

    def test_existing_publish_lock_is_actionable_and_not_stolen(self):
        lock = self.root / "workflow.mlview.json.lock"; lock.write_text("", encoding="utf-8")
        result = self.run_cli("publish", document())
        self.assertEqual("publish_locked", json.loads(result.stdout)["errors"][0]["code"])
        self.assertTrue(lock.exists())

    def test_deeply_nested_json_returns_sanitized_error(self):
        draft = self.root / "nested.json"
        draft.write_text("[" * 10000 + "]" * 10000, encoding="utf-8")
        result = subprocess.run([sys.executable, str(HELPER), "validate", str(draft), "--workspace", str(self.root)], text=True, capture_output=True)
        self.assertEqual(1, result.returncode)
        error = json.loads(result.stdout)["errors"][0]
        self.assertEqual(("invalid_json", "$", "nesting is too deep"), (error["code"], error["path"], error["message"]))
        self.assertEqual("", result.stderr)

    def test_output_io_errors_are_sanitized(self):
        blocker = self.root / "blocker"
        blocker.write_text("file", encoding="utf-8")
        result = self.run_cli("publish", document(), output="blocker/workflow.mlview.json")
        self.assertEqual(1, result.returncode)
        self.assertEqual("publication_io", json.loads(result.stdout)["errors"][0]["code"])
        self.assertNotIn(str(self.root), result.stdout + result.stderr)

    def test_publication_io_failure_removes_owned_lock(self):
        draft = self.root / "draft.json"; draft.write_text(json.dumps(document()), encoding="utf-8")
        stdout = StringIO()
        with mock.patch.object(artifact, "_publish_locked", side_effect=OSError("private path")), redirect_stdout(stdout):
            code = artifact.main(["publish", str(draft), "--workspace", str(self.root)])
        self.assertEqual(1, code)
        self.assertEqual("publication_io", json.loads(stdout.getvalue())["errors"][0]["code"])
        self.assertNotIn("private path", stdout.getvalue())
        self.assertFalse((self.root / "workflow.mlview.json.lock").exists())

    def test_competing_publishers_do_not_both_win(self):
        drafts = []
        for revision in ("race-a", "race-b"):
            doc = document(); doc["revision"] = {"id": revision}
            path = self.root / f"{revision}.json"; path.write_text(json.dumps(doc), encoding="utf-8"); drafts.append(path)
        commands = [[sys.executable, str(HELPER), "publish", str(path), "--workspace", str(self.root)] for path in drafts]
        processes = [subprocess.Popen(command, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE) for command in commands]
        results = [process.communicate(timeout=10) + (process.returncode,) for process in processes]
        self.assertEqual(1, sum(code == 0 for _, _, code in results), results)
        loser_codes = {json.loads(stdout)["errors"][0]["code"] for stdout, _, code in results if code != 0}
        self.assertTrue(loser_codes <= {"publish_locked", "revision_conflict"}, loser_codes)

    def test_upsert_replaces_one_record_and_clears_publication_stamp(self):
        doc = document()
        digest = artifact.validate(doc, self.root)[1]["train.py"]
        doc["verification"] = {"files": {"train.py": digest}, "publishedAt": "2026-09-18T12:00:00Z"}
        replacement = {"id": "n", "label": "Train carefully", "phase": "p", "basis": "observed", "evidence": ["ev"]}
        result, draft = self.run_upsert(doc, "nodes", replacement)
        self.assertEqual(0, result.returncode, result.stdout)
        response = json.loads(result.stdout)
        self.assertEqual("replaced", response["action"])
        edited = json.loads(draft.read_text(encoding="utf-8"))
        self.assertEqual([replacement], edited["nodes"])
        self.assertNotIn("verification", edited)
        self.assertEqual([], artifact.validate(edited, self.root)[0])

    def test_upsert_can_revise_a_checkpoint_with_stale_publication_fingerprints(self):
        doc = document()
        doc["verification"] = {"files": {"train.py": "0" * 64}, "publishedAt": "2026-09-18T12:00:00Z"}
        replacement = {"id": "n", "label": "Rechecked training", "phase": "p", "basis": "observed", "evidence": ["ev"]}
        result, draft = self.run_upsert(doc, "nodes", replacement)
        self.assertEqual(0, result.returncode, result.stdout)
        edited = json.loads(draft.read_text(encoding="utf-8"))
        self.assertNotIn("verification", edited)
        self.assertEqual("Rechecked training", edited["nodes"][0]["label"])

    def test_duplicate_json_members_and_existing_edit_lock_are_rejected(self):
        draft = self.root / "draft.json"
        draft.write_text(json.dumps(document()), encoding="utf-8")
        record = self.root / "record.json"
        record.write_text('{"id":"n","id":"other"}', encoding="utf-8")
        result = subprocess.run([
            sys.executable, str(HELPER), "upsert", "draft.json", "--workspace", str(self.root),
            "--collection", "nodes", "--record", "record.json",
        ], text=True, capture_output=True)
        self.assertEqual("invalid_json", json.loads(result.stdout)["errors"][0]["code"])

        record.write_text(json.dumps({"id": "n", "label": "N", "phase": "p", "basis": "observed", "evidence": ["ev"]}), encoding="utf-8")
        lock = self.root / "draft.json.lock"
        lock.write_text("", encoding="utf-8")
        result = subprocess.run([
            sys.executable, str(HELPER), "upsert", "draft.json", "--workspace", str(self.root),
            "--collection", "nodes", "--record", "record.json",
        ], text=True, capture_output=True)
        self.assertEqual("draft_locked", json.loads(result.stdout)["errors"][0]["code"])
        self.assertEqual(document(), json.loads(draft.read_text(encoding="utf-8")))
        self.assertTrue(lock.exists())

    def test_upsert_detects_a_noncooperating_draft_change(self):
        draft = self.root / "draft.json"; draft.write_text(json.dumps(document()), encoding="utf-8")
        replacement = {"id": "n", "label": "Replacement", "phase": "p", "basis": "observed", "evidence": ["ev"]}
        changed = document(); changed["title"] = "External edit"
        real_validate = artifact.validate
        calls = 0
        def changing_validate(doc, root, **kwargs):
            nonlocal calls
            calls += 1
            result = real_validate(doc, root, **kwargs)
            if calls == 2:
                draft.write_text(json.dumps(changed), encoding="utf-8")
            return result
        stdout = StringIO()
        with mock.patch.object(artifact, "validate", side_effect=changing_validate), redirect_stdout(stdout):
            code = artifact._upsert_draft(draft, "nodes", replacement, self.root)
        self.assertEqual(1, code)
        self.assertEqual("draft_conflict", json.loads(stdout.getvalue())["errors"][0]["code"])
        self.assertEqual("External edit", json.loads(draft.read_text(encoding="utf-8"))["title"])
        self.assertFalse(any(self.root.glob(".mlview-draft-*.tmp")))

    def test_upsert_rejects_nonobject_checkpoint_and_published_target(self):
        record = {"id": "n", "label": "N", "phase": "p", "basis": "observed", "evidence": ["ev"]}
        result, draft = self.run_upsert([], "nodes", record)
        self.assertEqual(1, result.returncode)
        self.assertEqual("checkpoint_invalid", json.loads(result.stdout)["errors"][0]["code"])
        self.assertEqual([], json.loads(draft.read_text(encoding="utf-8")))

        published = self.root / "workflow.mlview.json"
        published.write_text(json.dumps(document()), encoding="utf-8")
        record_path = self.root / "record.json"
        record_path.write_text(json.dumps(record), encoding="utf-8")
        before = published.read_bytes()
        result = subprocess.run([
            sys.executable, str(HELPER), "upsert", published.name, "--workspace", str(self.root),
            "--collection", "nodes", "--record", record_path.name,
        ], text=True, capture_output=True)
        self.assertEqual("published_target", json.loads(result.stdout)["errors"][0]["code"])
        self.assertEqual(before, published.read_bytes())

    def test_oversized_conflict_read_preserves_the_checkpoint(self):
        draft = self.root / "draft.json"
        original = json.dumps(document()).encode("utf-8")
        draft.write_bytes(original)
        replacement = {"id": "n", "label": "Replacement", "phase": "p", "basis": "observed", "evidence": ["ev"]}
        with mock.patch.object(artifact, "_read_bounded", side_effect=[original, ValueError("grew too large")]), redirect_stdout(StringIO()) as stdout:
            code = artifact._upsert_draft(draft, "nodes", replacement, self.root)
        self.assertEqual(1, code)
        self.assertEqual("draft_conflict", json.loads(stdout.getvalue())["errors"][0]["code"])
        self.assertEqual(original, draft.read_bytes())
        self.assertFalse(any(self.root.glob(".mlview-draft-*.tmp")))

    def test_invalid_upsert_preserves_draft_bytes(self):
        invalid_edge = {"id": "bad", "source": "n", "target": "missing", "label": "next", "basis": "observed", "evidence": ["ev"]}
        result, draft = self.run_upsert(document(), "edges", invalid_edge)
        before = json.dumps(document()).encode()
        self.assertNotEqual(0, result.returncode)
        self.assertIn("reference", {error["code"] for error in json.loads(result.stdout)["errors"]})
        self.assertEqual(before, draft.read_bytes())
        self.assertFalse(any(self.root.glob(".mlview-draft-*.tmp")))

    def test_upsert_refuses_invalid_checkpoint_and_symlink_target(self):
        invalid = document(); invalid["nodes"][0]["phase"] = "missing"
        result, draft = self.run_upsert(invalid, "nodes", {"id": "n", "label": "N", "phase": "p", "basis": "observed", "evidence": ["ev"]})
        self.assertEqual("checkpoint_invalid", json.loads(result.stdout)["errors"][0]["code"])
        link = self.root / "linked.json"; link.symlink_to(draft)
        record_path = self.root / "record.json"
        linked = subprocess.run([
            sys.executable, str(HELPER), "upsert", "linked.json", "--workspace", str(self.root),
            "--collection", "nodes", "--record", str(record_path),
        ], text=True, capture_output=True)
        self.assertEqual("draft_path", json.loads(linked.stdout)["errors"][0]["code"])

    # Helpers for the contract tests below.

    def write_draft(self, doc, name="draft.json"):
        draft = self.root / name
        draft.parent.mkdir(parents=True, exist_ok=True)
        draft.write_text(json.dumps(doc), encoding="utf-8")
        return draft

    def run_main(self, *args):
        stdout, stderr = StringIO(), StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            code = artifact.main(list(args))
        self.assertEqual("", stderr.getvalue())
        lines = stdout.getvalue().splitlines()
        self.assertEqual(1, len(lines), stdout.getvalue())
        self.assertNotIn(str(self.root), stdout.getvalue())
        return code, json.loads(lines[0])

    def run_raw(self, *args, cwd=None):
        result = subprocess.run([sys.executable, str(HELPER), *args], text=True, capture_output=True, cwd=cwd)
        self.assertEqual("", result.stderr)
        self.assertNotIn(str(self.root), result.stdout)
        return result.returncode, json.loads(result.stdout)

    def codes(self, doc, warnings=None):
        return {error["code"] for error in artifact.validate(doc, self.root, warnings=warnings)[0]}

    def test_null_node_parent_is_rejected_and_not_published(self):
        doc = document()
        doc["nodes"].append({"id": "child", "label": "Child", "phase": "p", "parent": None, "basis": "observed", "evidence": ["ev"]})
        errors = self.validate(doc)
        parent = [error for error in errors if error["code"] == "parent"]
        self.assertEqual("nodes[1].parent", parent[0]["path"])
        self.assertEqual("must be the ID of a different node; omit parent for root nodes", parent[0]["message"])
        for value in ("", "missing", "child"):
            with self.subTest(parent=value):
                doc["nodes"][1]["parent"] = value
                self.assertIn("parent", self.codes(doc))
        doc["nodes"][1]["parent"] = None
        result = self.run_cli("publish", doc)
        self.assertEqual(1, result.returncode)
        self.assertFalse((self.root / "workflow.mlview.json").exists())

    def test_null_verification_is_a_type_error(self):
        doc = document(); doc["verification"] = None
        errors = self.validate(doc)
        self.assertEqual([("type", "verification")], [(error["code"], error["path"]) for error in errors])

    def test_publish_refuses_an_artifact_over_the_size_limit(self):
        self.assertEqual(0, self.run_cli("publish", document()).returncode)
        artifact_path = self.root / "workflow.mlview.json"
        before = artifact_path.read_bytes()
        second = document(); second["revision"] = {"id": "r2", "parent": "r1"}
        second["nodes"][0]["detail"] = "x" * 500
        draft = self.write_draft(second)
        # The existing artifact and the draft must still fit (the helper refuses to publish over an
        # oversize artifact); only the new revision is too large.
        limit = max(len(before), len(draft.read_bytes())) + 10
        with mock.patch.object(artifact, "MAX_DOCUMENT", limit):
            code, response = self.run_main("publish", str(draft), "--workspace", str(self.root))
        self.assertEqual(1, code)
        error = response["errors"][0]
        self.assertEqual(("document_too_large", "$"), (error["code"], error["path"]))
        self.assertRegex(error["message"], rf"^published artifact would be \d+ bytes; the limit is {limit}$")
        self.assertEqual(before, artifact_path.read_bytes())
        self.assertFalse(any(self.root.glob(".mlview-*.tmp")))
        self.assertFalse((self.root / "workflow.mlview.json.lock").exists())

    def test_unpaired_surrogates_are_rejected_by_every_command(self):
        doc = document(); doc["title"] = "Loss \ud83d spike"
        errors = self.validate(doc)
        self.assertIn(("text_encoding", "$.title", "contains an unpaired surrogate; use valid Unicode text"), {(e["code"], e["path"], e["message"]) for e in errors})
        keyed = document(); keyed["nodes"][0]["\udc00"] = 1
        self.assertIn("text_encoding", self.codes(keyed))
        for command in ("validate", "publish"):
            with self.subTest(command=command):
                code, response = self.run_raw(command, str(self.write_draft(doc)), "--workspace", str(self.root))
                self.assertEqual(1, code)
                self.assertIn("text_encoding", {error["code"] for error in response["errors"]})
        self.assertFalse((self.root / "workflow.mlview.json").exists())
        record = {"id": "n", "label": "Bad \udc00 label", "phase": "p", "basis": "observed", "evidence": ["ev"]}
        result, draft = self.run_upsert(document(), "nodes", record)
        self.assertEqual(1, result.returncode)
        self.assertEqual("", result.stderr)
        self.assertIn("text_encoding", {error["code"] for error in json.loads(result.stdout)["errors"]})
        self.assertEqual(document(), json.loads(draft.read_text(encoding="utf-8")))

    def test_binary_and_latin1_inspected_files_are_fingerprinted_from_raw_bytes(self):
        pdf = b"%PDF-1.4\n\x00\xff\xfe binary\n%%EOF\n"
        latin1 = "name = caf\xe9\n".encode("latin-1")
        (self.root / "paper.pdf").write_bytes(pdf)
        (self.root / "latin1.cfg").write_bytes(latin1)
        doc = document(); doc["coverage"]["inspectedFiles"] += ["paper.pdf", "latin1.cfg"]
        result = self.run_cli("publish", doc)
        self.assertEqual(0, result.returncode, result.stdout)
        self.assertNotIn("warnings", json.loads(result.stdout))
        files = json.loads((self.root / "workflow.mlview.json").read_text(encoding="utf-8"))["verification"]["files"]
        self.assertEqual(hashlib.sha256(pdf).hexdigest(), files["paper.pdf"])
        self.assertEqual(hashlib.sha256(latin1).hexdigest(), files["latin1.cfg"])

    def test_oversize_inspected_file_is_listed_without_a_fingerprint(self):
        (self.root / "big.bin").write_bytes(b"a" * 100)
        doc = document(); doc["coverage"]["inspectedFiles"].append("big.bin")
        draft = self.write_draft(doc)
        with mock.patch.object(artifact, "MAX_SOURCE", 64):
            code, response = self.run_main("validate", str(draft), "--workspace", str(self.root))
        self.assertEqual(0, code, response)
        self.assertEqual({"train.py"}, set(response["files"]))
        self.assertEqual([{"code": "not_fingerprinted", "path": "coverage.inspectedFiles[1]", "message": "file is larger than 64 bytes; listed without a freshness fingerprint"}], response["warnings"])

    def test_inspected_directory_is_rejected(self):
        (self.root / "sub").mkdir()
        doc = document(); doc["coverage"]["inspectedFiles"].append("sub")
        errors = self.validate(doc)
        self.assertEqual([("invalid_path", "coverage.inspectedFiles[1]")], [(e["code"], e["path"]) for e in errors])

    def test_relative_draft_resolves_against_the_workspace(self):
        self.write_draft(document(), ".mlview/llm/run/draft.json")
        for command in ("validate", "publish"):
            with self.subTest(command=command):
                code, response = self.run_raw(command, ".mlview/llm/run/draft.json", "--workspace", self.root.name, cwd=self.root.parent)
                self.assertEqual(0, code, response)
        self.assertTrue((self.root / "workflow.mlview.json").is_file())

    def test_draft_path_syntax_errors(self):
        for value in ("sub\\draft.json", "C:draft.json"):
            with self.subTest(value=value):
                code, response = self.run_raw("validate", value, "--workspace", str(self.root))
                self.assertEqual(1, code)
                self.assertEqual(("draft_path", "draft"), (response["errors"][0]["code"], response["errors"][0]["path"]))

    def test_missing_draft_is_draft_not_found(self):
        code, response = self.run_raw("validate", "missing/draft.json", "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual([{"code": "draft_not_found", "path": "draft", "message": "draft file does not exist (relative paths are resolved against --workspace)"}], response["errors"])
        code, response = self.run_raw("validate", str(self.root / "missing" / "draft.json"), "--workspace", str(self.root))
        self.assertEqual([{"code": "draft_not_found", "path": "draft", "message": "draft file does not exist"}], response["errors"])
        record = self.root / "record.json"; record.write_text("{}", encoding="utf-8")
        self.write_draft(document())
        code, response = self.run_raw("upsert", "missing.json", "--workspace", str(self.root), "--collection", "nodes", "--record", "record.json")
        self.assertEqual("draft_not_found", response["errors"][0]["code"])

    def test_oversized_draft_is_draft_too_large(self):
        draft = self.root / "draft.json"; draft.write_bytes(b" " * (artifact.MAX_DOCUMENT + 1))
        code, response = self.run_raw("validate", str(draft), "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual([{"code": "draft_too_large", "path": "draft", "message": "draft file exceeds 2097152 bytes"}], response["errors"])

    def test_non_utf8_draft_is_draft_encoding(self):
        draft = self.root / "draft.json"; draft.write_bytes(b'{"title": "caf\xe9"}')
        code, response = self.run_raw("publish", str(draft), "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual(("draft_encoding", "draft"), (response["errors"][0]["code"], response["errors"][0]["path"]))

    def test_parse_error_reports_line_and_column(self):
        draft = self.root / "draft.json"; draft.write_text('{\n  "title": "x"\n  "nodes": []\n}\n', encoding="utf-8")
        code, response = self.run_raw("validate", str(draft), "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual([{"code": "invalid_json", "path": "$", "message": "Expecting ',' delimiter at line 3, column 3", "line": 3, "column": 3}], response["errors"])

    def test_duplicate_member_error_names_the_key(self):
        draft = self.root / "draft.json"; draft.write_text('{"title": "a", "title": "b"}', encoding="utf-8")
        code, response = self.run_raw("validate", str(draft), "--workspace", str(self.root))
        self.assertEqual(1, code)
        continued = "; the rest of the draft was validated with its last value, as JSON.parse reads it"
        self.assertEqual({"code": "invalid_json", "path": "$", "member": "title", "message": "duplicate JSON member: title" + continued}, response["errors"][0])
        draft.write_text('{"%s": 1, "%s": 2}' % ("k" * 300, "k" * 300), encoding="utf-8")
        code, response = self.run_raw("validate", str(draft), "--workspace", str(self.root))
        self.assertEqual("duplicate JSON member: " + "k" * 200 + continued, response["errors"][0]["message"])

    def test_record_errors_use_the_record_path(self):
        self.write_draft(document())
        base = ("upsert", "draft.json", "--workspace", str(self.root), "--collection", "nodes", "--record")
        code, response = self.run_raw(*base, "missing-record.json")
        self.assertEqual([{"code": "draft_not_found", "path": "record", "message": "record file does not exist (relative paths are resolved against --workspace)"}], response["errors"])
        outside = self.root.parent / (self.root.name + "-record.json")
        outside.write_text("{}", encoding="utf-8")
        try:
            code, response = self.run_raw(*base, str(outside))
            self.assertEqual(("draft_path", "record"), (response["errors"][0]["code"], response["errors"][0]["path"]))
        finally: outside.unlink()
        (self.root / "record.json").write_text('{"id": ', encoding="utf-8")
        code, response = self.run_raw(*base, "record.json")
        self.assertEqual(("invalid_json", "record"), (response["errors"][0]["code"], response["errors"][0]["path"]))
        self.assertIn("line", response["errors"][0])

    def test_revision_conflict_names_the_published_revision(self):
        orphan = document(); orphan["revision"] = {"id": "r2", "parent": "r1"}
        result = self.run_cli("publish", orphan)
        self.assertEqual("no artifact is published at workflow.mlview.json; omit revision.parent", json.loads(result.stdout)["errors"][0]["message"])
        self.assertEqual(0, self.run_cli("publish", document()).returncode)
        for revision in ({"id": "r2", "parent": "wrong"}, {"id": "r2"}):
            with self.subTest(revision=revision):
                stale = document(); stale["revision"] = revision
                error = json.loads(self.run_cli("publish", stale).stdout)["errors"][0]
                self.assertEqual(("revision_conflict", "does not match the published revision r1"), (error["code"], error["message"]))

    def test_producer_error_lists_supported_hosts(self):
        doc = document(); doc["producer"]["host"] = "claude"
        error = [e for e in self.validate(doc) if e["code"] == "producer"][0]
        self.assertIn("copilot, codex, claude-code, unknown", error["message"])

    def test_quote_mismatch_shows_the_first_difference(self):
        error = [e for e in self.validate(document(quote="def train()")) if e["code"] == "quote_mismatch"][0]
        self.assertEqual('quote does not exactly match the cited lines of evidence "ev" (train.py, line 1). '
                         'First difference at line 1 of the quote (source line 1), column 12: '
                         'the quote has "def train()" where the cited lines have "def train():". '
                         'The quote is only part of the cited lines; quote complete lines exactly, or narrow the range to the lines you quote.',
                         error["message"])
        self.assertEqual({"rangeLine": 1, "line": 1, "column": 12, "startColumn": 1, "quote": "def train()", "cited": "def train():"}, error["difference"])
        (self.root / "long.py").write_text("x" * 150 + "\n" + "y" * 150 + "\n", encoding="utf-8")
        doc = document("long.py", "x" * 150 + "\n" + "y" * 149 + "z"); doc["evidence"][0]["endLine"] = 2
        error = [e for e in self.validate(doc) if e["code"] == "quote_mismatch"][0]
        # The difference is past character 200 of the quote; the message shows it, bounded.
        self.assertEqual({"rangeLine": 2, "line": 2, "column": 150, "startColumn": 120, "quote": "y" * 30 + "z", "cited": "y" * 31}, error["difference"])
        self.assertIn('the quote has "%s" where the cited lines have "%s" (both shown from column 120)' % ("y" * 30 + "z", "y" * 31), error["message"])

    def test_owned_path_predicate(self):
        owned = (".mlview/llm/run/draft.json", ".MLView/notes.md", ".agents/skills/mlview/SKILL.md", ".claude/skills/mlview/scripts/artifact.py",
                 ".github/skills/MLVIEW/references/x.md", "workflow.mlview.json", "sub/Diagram.MLView.JSON", "old.draft.json", "a/b.DRAFT.json")
        project = ("skills/mlview/SKILL.md", "train.py", ".mlviewer/x.py", "mlview.json", "draft.jsonl", ".agents/skills/other/SKILL.md", "notes.mlview.json.bak")
        for rel in owned:
            with self.subTest(rel=rel): self.assertTrue(artifact.is_owned_path(rel))
        for rel in project:
            with self.subTest(rel=rel): self.assertFalse(artifact.is_owned_path(rel))
        # U+017F (long s) and U+212A (Kelvin sign) fold to s and k, as APFS resolves them.
        for rel in (".claude/\u017fkills/mlview/SKILL.md", ".agents/s\u212aills/mlview/SKILL.md", ".github/\u017fKILLS/mlview/x",
                    "other.mlview.j\u017fon", "notes.draft.j\u017fon", ".mlview/\u212a.md"):
            with self.subTest(rel=rel): self.assertTrue(artifact.is_owned_path(rel))
        for rel in (".mlv\u0130ew/x", ".claude/\u0161kills/mlview/SKILL.md", "\u212aeras.mlview.jsonl"):
            with self.subTest(rel=rel): self.assertFalse(artifact.is_owned_path(rel))

    def test_refinement_listing_the_artifact_is_not_fingerprinted(self):
        self.assertEqual(0, self.run_cli("publish", document()).returncode)
        second = document(); second["revision"] = {"id": "r2", "parent": "r1"}
        second["coverage"]["inspectedFiles"].append("workflow.mlview.json")
        result = self.run_cli("publish", second)
        self.assertEqual(0, result.returncode, result.stdout)
        response = json.loads(result.stdout)
        self.assertEqual([{"code": "excluded_inspected", "path": "coverage.inspectedFiles[1]", "message": "MLView-owned file is listed but not fingerprinted; list only project files"}], response["warnings"])
        published = json.loads((self.root / "workflow.mlview.json").read_text(encoding="utf-8"))
        self.assertEqual({"train.py"}, set(published["verification"]["files"]))
        code, check = self.run_raw("validate", "workflow.mlview.json", "--workspace", str(self.root))
        self.assertEqual(0, code, check)
        self.assertEqual([], check["errors"])
        self.assertEqual(["excluded_inspected"], [w["code"] for w in check["warnings"]])

    def test_evidence_on_mlview_files_is_excluded(self):
        self.write_draft(document(), "workflow.mlview.json")
        for rel in ("workflow.mlview.json", ".mlview/llm/run/draft.json", ".Agents/Skills/MLView/SKILL.md"):
            with self.subTest(rel=rel):
                errors = self.validate(document(rel, "{"))
                self.assertEqual([("excluded_evidence", "evidence[0].file")], [(e["code"], e["path"]) for e in errors if e["path"].startswith("evidence")])
                self.assertEqual("evidence must cite project files, not an MLView artifact, draft or installed MLView skill file", errors[0]["message"])

    def test_output_must_end_in_mlview_json(self):
        result = self.run_cli("publish", document(), output="diagram.json")
        self.assertEqual(1, result.returncode)
        self.assertEqual([{"code": "output_path", "path": "--output", "message": "must be a workspace-relative path ending in .mlview.json"}], json.loads(result.stdout)["errors"])
        self.assertFalse((self.root / "diagram.json").exists())
        result = self.run_cli("publish", document(), output="out/Diagram.MLView.JSON")
        self.assertEqual(0, result.returncode, result.stdout)
        self.assertEqual("out/Diagram.MLView.JSON", json.loads(result.stdout)["output"])

    def test_installed_skill_files_are_listed_without_a_fingerprint(self):
        skill = self.root / ".agents/skills/mlview/SKILL.md"
        skill.parent.mkdir(parents=True); skill.write_text("changed after publish\n", encoding="utf-8")
        doc = document(); doc["coverage"]["inspectedFiles"].append(".agents/skills/mlview/SKILL.md")
        digest = artifact.validate(document(), self.root)[1]["train.py"]
        doc["verification"] = {"files": {"train.py": digest, ".agents/skills/mlview/SKILL.md": "0" * 64}, "publishedAt": "2026-09-25T00:00:00Z"}
        warnings = []
        errors, hashes = artifact.validate(doc, self.root, warnings=warnings)
        self.assertEqual([], errors)
        self.assertEqual({"train.py"}, set(hashes))
        self.assertEqual([("excluded_inspected", "coverage.inspectedFiles[1]")], [(w["code"], w["path"]) for w in warnings])
        skill.unlink()
        self.assertEqual([], artifact.validate(doc, self.root)[0])
        doc["coverage"]["inspectedFiles"][1] = ".agents/skills/mlview/../SKILL.md"
        self.assertEqual({"path_outside_workspace"}, self.codes(doc))

    def test_narrowed_scope_verification_key_is_ignored(self):
        (self.root / "config.yaml").write_text("batch: 8\n", encoding="utf-8")
        first = document(); first["coverage"]["inspectedFiles"].append("config.yaml")
        self.assertEqual(0, self.run_cli("publish", first).returncode)
        published = json.loads((self.root / "workflow.mlview.json").read_text(encoding="utf-8"))
        (self.root / "config.yaml").write_text("batch: 16\n", encoding="utf-8")
        narrowed = document(); narrowed["revision"] = {"id": "r2", "parent": "r1"}
        narrowed["verification"] = published["verification"]
        narrowed["verification"]["files"]["unlisted/other.py"] = "1" * 64
        result = self.run_cli("publish", narrowed)
        self.assertEqual(0, result.returncode, result.stdout)
        files = json.loads((self.root / "workflow.mlview.json").read_text(encoding="utf-8"))["verification"]["files"]
        self.assertEqual({"train.py"}, set(files))

    def test_bundled_example_validates_with_the_helper(self):
        example = json.loads((HELPER.parents[1] / "references" / "workflow-example.json").read_text(encoding="utf-8"))
        (self.root / "train.py").write_bytes((Path(__file__).parent / "fixtures" / "example-workspace" / "train.py").read_bytes())
        self.assertEqual([], self.validate(example))
        self.assertEqual("example-model", example["producer"]["model"])
        # It shows the structure SKILL.md asks for: a loop node with children and a loop back-edge,
        # a state node, an inferred node, and only the recommended kinds.
        nodes = {node["id"]: node for node in example["nodes"]}
        loops = {node_id for node_id, node in nodes.items() if node.get("kind") == "loop"}
        self.assertTrue(loops and any(node.get("parent") in loops for node in nodes.values()))
        self.assertTrue(any(edge.get("kind") == "loop" and nodes[edge["target"]].get("parent") in loops for edge in example["edges"]))
        self.assertIn("state", {node.get("kind") for node in nodes.values()})
        self.assertIn("inferred", {node["basis"] for node in nodes.values()})
        self.assertLessEqual({edge.get("kind") for edge in example["edges"]}, {"data", "control", "call", "config", "state", "loop", "output"})
        self.assertLessEqual({node.get("kind") for node in nodes.values()}, {
            "operation", "data", "model", "state", "objective", "optimizer", "evaluation", "metric", "output", "config", "loop",
            "branch", "group", "entrypoint", "artifact"})

    def test_bom_source_accepts_line1_quote_with_or_without_the_bom(self):
        raw = b"\xef\xbb\xbfimport torch\nx = 1\n"
        (self.root / "bom.py").write_bytes(raw)
        for quote in ("import torch", "\ufeffimport torch"):
            with self.subTest(quote=quote):
                errors, hashes = artifact.validate(document("bom.py", quote), self.root)
                self.assertEqual([], errors)
                self.assertEqual(hashlib.sha256(raw).hexdigest(), hashes["bom.py"])
        doc = document("bom.py", "import torch\nx = 1"); doc["evidence"][0]["endLine"] = 2
        self.assertEqual([], self.validate(doc))
        doc = document("bom.py", "\ufeffx = 1"); doc["evidence"][0].update(line=2, endLine=2)
        self.assertIn("quote_mismatch", self.codes(doc))
        notebook = {"cells": [{"cell_type": "code", "source": ["train(x)"]}], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
        (self.root / "bom.ipynb").write_bytes(b"\xef\xbb\xbf" + json.dumps(notebook).encode("utf-8"))
        self.assertEqual([], self.validate(document("bom.ipynb", "train(x)", cell=0)))

    def test_resolve_runtime_errors_are_reported_as_json(self):
        (self.root / "loop.py").write_text("x = 1\n", encoding="utf-8")
        real_resolve = Path.resolve
        def looping(path, *args, **kwargs):
            if path.name in {"loop.py", "loop.mlview.json", "loop.draft.json"}:
                raise RuntimeError(f"Symlink loop from {path}")
            return real_resolve(path, *args, **kwargs)
        draft = self.write_draft(document("loop.py", "x = 1"))
        with mock.patch.object(Path, "resolve", looping):
            code, response = self.run_main("validate", str(draft), "--workspace", str(self.root))
            self.assertEqual(1, code)
            self.assertEqual(("path_outside_workspace", "evidence[0].file"), (response["errors"][0]["code"], response["errors"][0]["path"]))
            code, response = self.run_main("publish", str(self.write_draft(document())), "--workspace", str(self.root), "--output", "loop.mlview.json")
            self.assertEqual(("output_path", 1), (response["errors"][0]["code"], code))
            self.write_draft(document(), "loop.draft.json")
            code, response = self.run_main("upsert", "loop.draft.json", "--workspace", str(self.root), "--collection", "nodes", "--record", "record.json")
            self.assertEqual(("draft_path", "draft"), (response["errors"][0]["code"], response["errors"][0]["path"]))

    def test_unexpected_exception_is_a_sanitized_internal_error(self):
        draft = self.write_draft(document())
        with mock.patch.object(artifact, "_match_mode", side_effect=ZeroDivisionError(str(self.root))):
            code, response = self.run_main("publish", str(draft), "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual({"ok": False, "errors": [{"code": "internal_error", "path": "$", "message": "the helper failed unexpectedly (ZeroDivisionError)"}]}, response)
        self.assertFalse((self.root / "workflow.mlview.json.lock").exists())
        self.assertFalse((self.root / "workflow.mlview.json").exists())
        self.assertFalse(any(self.root.glob(".mlview-*.tmp")))

    def test_notebooks_with_nan_or_infinity_are_not_json(self):
        # json.loads accepts NaN and Infinity by default and the viewer's JSON.parse does not, so the
        # helper refuses a cited notebook that holds them: a citation it accepts loads in the viewer.
        message = "cited notebook is not valid JSON (NaN, Infinity or a syntax error); the viewer cannot read it"
        for constant in ("NaN", "Infinity", "-Infinity", "nan", "1,"):
            with self.subTest(constant=constant):
                text = '{"cells": [{"cell_type": "code", "execution_count": %s, "source": ["fit(x)"]}], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}' % constant
                (self.root / "flow.ipynb").write_text(text, encoding="utf-8")
                self.assertIsNone(artifact._parse_notebook(text))
                errors = self.validate(document("flow.ipynb", "fit(x)", cell=0))
                self.assertEqual([("notebook_cell", "evidence[0].cell", message)], [(e["code"], e["path"], e["message"]) for e in errors])
        # A cell that does not exist in a valid notebook keeps its own message.
        (self.root / "flow.ipynb").write_text('{"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}', encoding="utf-8")
        self.assertEqual(["cell does not identify valid notebook source"], [e["message"] for e in self.validate(document("flow.ipynb", "fit(x)", cell=0))])

    def test_duplicate_notebook_members_keep_the_last_value_like_json_parse(self):
        text = '{"cells": [{"cell_type": "code", "source": ["old(x)"], "source": ["fit(x)"]}], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}'
        (self.root / "flow.ipynb").write_text(text, encoding="utf-8")
        self.assertEqual([], self.validate(document("flow.ipynb", "fit(x)", cell=0)))
        self.assertIn("quote_mismatch", {e["code"] for e in self.validate(document("flow.ipynb", "old(x)", cell=0))})

    def test_deeply_nested_notebook_metadata_is_a_notebook_cell_error(self):
        # json.loads raises RecursionError at 20000 levels on Python 3.10-3.13 but parses it on 3.14
        # (8 MiB stack), and raises it at 1,000,000 levels on every version; the helper refuses by an
        # explicit depth, so both paths give the same result.
        def notebook(arrays):
            nested = "[" * arrays + "]" * arrays
            return '{"cells": [{"cell_type": "code", "source": "train(x)"}], "metadata": {"deep": %s}, "nbformat": 4, "nbformat_minor": 5}' % nested
        depth_message = f"cited notebook nests JSON more than {artifact.MAX_NOTEBOOK_DEPTH} levels deep; the helper does not read it"
        # The root object and "metadata" are two levels, so 498 arrays reach the limit exactly.
        for arrays, expected in ((artifact.MAX_NOTEBOOK_DEPTH - 2, []),
                                 (artifact.MAX_NOTEBOOK_DEPTH - 1, [("notebook_cell", "evidence[0].cell", depth_message)]),
                                 (20000, [("notebook_cell", "evidence[0].cell", depth_message)]),
                                 (1_000_000, [("notebook_cell", "evidence[0].cell", depth_message)])):
            with self.subTest(arrays=arrays):
                (self.root / "deep.ipynb").write_text(notebook(arrays), encoding="utf-8")
                errors = self.validate(document("deep.ipynb", "train(x)", cell=0))
                self.assertEqual(expected, [(e["code"], e["path"], e["message"]) for e in errors])

    @unittest.skipIf(os.name == "nt", "POSIX file modes")
    def test_replacement_files_keep_the_target_mode_or_honour_the_umask(self):
        draft = self.write_draft(document())
        artifact_path = self.root / "workflow.mlview.json"
        old = os.umask(0o027)
        try:
            self.assertEqual(0, self.run_main("publish", str(draft), "--workspace", str(self.root))[0])
            self.assertEqual(0o640, artifact_path.stat().st_mode & 0o777)
            os.chmod(artifact_path, 0o644)
            second = document(); second["revision"] = {"id": "r2", "parent": "r1"}
            os.umask(0o077)
            self.assertEqual(0, self.run_main("publish", str(self.write_draft(second)), "--workspace", str(self.root))[0])
            self.assertEqual(0o644, artifact_path.stat().st_mode & 0o777)
            checkpoint = self.write_draft(document(), "checkpoint.draft.json"); os.chmod(checkpoint, 0o644)
            (self.root / "record.json").write_text(json.dumps({"id": "n", "label": "Renamed", "phase": "p", "basis": "observed", "evidence": ["ev"]}), encoding="utf-8")
            code, response = self.run_main("upsert", "checkpoint.draft.json", "--workspace", str(self.root), "--collection", "nodes", "--record", "record.json")
            self.assertEqual(0, code, response)
            self.assertEqual(0o644, checkpoint.stat().st_mode & 0o777)
        finally:
            os.umask(old)

    def test_notebook_is_parsed_once_for_many_citations(self):
        source = [f"step_{i} = {i}\n" for i in range(200)]
        notebook = {"cells": [{"cell_type": "code", "source": source}], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
        (self.root / "many.ipynb").write_text(json.dumps(notebook), encoding="utf-8")
        doc = document("many.ipynb", "step_0 = 0", cell=0)
        doc["evidence"] = [{"id": f"ev{i}", "file": "many.ipynb", "cell": 0, "line": i + 1, "endLine": i + 1, "quote": f"step_{i} = {i}"} for i in range(200)]
        doc["nodes"][0]["evidence"] = ["ev0"]
        with mock.patch.object(artifact, "_read_notebook", wraps=artifact._read_notebook) as parse:
            self.assertEqual([], self.validate(doc))
        self.assertEqual(1, parse.call_count)

    def test_drive_qualified_and_nul_paths_are_rejected(self):
        drive = "must be a slash-separated relative path without a drive letter"
        errors = self.validate(document("C:/x/train.py", "def train():"))
        self.assertIn(("invalid_path", "evidence[0].file", drive), {(e["code"], e["path"], e["message"]) for e in errors})
        doc = document(); doc["request"]["entrypoints"] = ["a\u0000b.py", "C:/train.py", "train.py"]
        errors = self.validate(doc)
        self.assertEqual([("invalid_path", "request.entrypoints[0]"), ("invalid_path", "request.entrypoints[1]")], [(e["code"], e["path"]) for e in errors])
        self.assertEqual(drive, errors[1]["message"])
        doc = document(); doc["coverage"]["inspectedFiles"].append("c:train.py")
        self.assertEqual({"invalid_path"}, self.codes(doc))
        doc = document(); doc["verification"] = {"files": {"C:/train.py": "0" * 64}, "publishedAt": "2026-09-25T00:00:00Z"}
        self.assertEqual({"invalid_path"}, self.codes(doc))
        result = self.run_cli("publish", document(), output="C:/x/workflow.mlview.json")
        self.assertEqual([{"code": "output_path", "path": "--output", "message": drive}], json.loads(result.stdout)["errors"])

    def upsert_raw(self, target, record):
        (self.root / "record.json").write_text(json.dumps(record), encoding="utf-8")
        return self.run_raw("upsert", target, "--workspace", str(self.root), "--collection", "nodes", "--record", "record.json")

    def test_upsert_refuses_published_artifacts_in_any_case_spelling(self):
        # The guard folds case like --output and the owned-path rule.
        record = {"id": "n2", "label": "N2", "phase": "p", "basis": "observed", "evidence": ["ev"]}
        self.assertEqual(0, self.run_cli("publish", document(), output="Diagram.MLVIEW.JSON").returncode)
        upper = self.root / "Diagram.MLVIEW.JSON"
        before = upper.read_bytes()
        code, response = self.upsert_raw("Diagram.MLVIEW.JSON", record)
        self.assertEqual((1, "published_target"), (code, response["errors"][0]["code"]))
        self.assertEqual(before, upper.read_bytes())
        self.assertEqual(0, self.run_cli("publish", document()).returncode)
        published = self.root / "workflow.mlview.json"
        before = published.read_bytes()
        for alias in ("WORKFLOW.MLVIEW.JSON", "workflow.mlview.jſon"):
            with self.subTest(alias=alias):
                try:
                    aliased = os.path.samefile(self.root / alias, published)
                except OSError:
                    aliased = False
                if not aliased:
                    self.skipTest("the file system does not map this spelling onto the artifact")
                code, response = self.upsert_raw(alias, record)
                self.assertEqual((1, "published_target"), (code, response["errors"][0]["code"]))
                self.assertEqual(before, published.read_bytes())

    def test_missing_workspace_is_reported(self):
        # A --workspace that does not exist is not a directory of workspace files.
        draft = self.write_draft(document())
        code, response = self.run_raw("validate", str(draft), "--workspace", str(self.root / "missing"))
        self.assertEqual(1, code)
        self.assertEqual([{"code": "workspace_path", "path": "--workspace", "message": "must be an existing directory (the VS Code workspace folder that will contain the artifact)"}], response["errors"])

    def test_tracked_file_limit_is_reported_by_validate_and_publish(self):
        # verification.files holds at most 2000 keys, so validate refuses more tracked files.
        (self.root / "ctx").mkdir()
        doc = document()
        doc["coverage"]["inspectedFiles"] = [f"ctx/f{i}.txt" for i in range(2000)]
        for rel in doc["coverage"]["inspectedFiles"]: (self.root / rel).write_text("x\n", encoding="utf-8")
        message = "at most 2000 distinct tracked files (cited evidence files plus inspected project files) can be fingerprinted; list fewer files"
        errors = self.validate(doc)
        self.assertEqual([("limit", "coverage.inspectedFiles", message)], [(e["code"], e["path"], e["message"]) for e in errors])
        result = self.run_cli("publish", doc)
        self.assertEqual(1, result.returncode)
        self.assertEqual(["limit"], [e["code"] for e in json.loads(result.stdout)["errors"]])
        doc["coverage"]["inspectedFiles"][-1] = "train.py"  # the cited file inside the list: 2000 tracked
        self.assertEqual([], self.validate(doc))
        doc["coverage"]["inspectedFiles"][-1] = ".mlview/notes.md"  # owned entries are not tracked: 1999 + train.py
        self.assertEqual([], self.validate(doc))

    def test_final_publish_problems_that_are_not_source_changes_are_reported_as_is(self):
        # source_changed only when fingerprints move.
        draft = self.write_draft(document())
        real_validate = artifact.validate
        calls = 0
        def final_error(doc, root, **kwargs):
            nonlocal calls
            calls += 1
            errors, hashes = real_validate(doc, root, **kwargs)
            return (errors + [{"code": "limit", "path": "verification.files", "message": "must contain at most 2000 entries"}] if calls == 2 else errors), hashes
        with mock.patch.object(artifact, "validate", side_effect=final_error):
            code, response = self.run_main("publish", str(draft), "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual(["limit"], [e["code"] for e in response["errors"]])
        self.assertFalse((self.root / "workflow.mlview.json").exists())

    def test_nesting_beyond_the_depth_limit_is_invalid_json_on_every_python(self):
        # Validate walks never see deep structures (3.12+ parses far deeper than the recursion limit).
        # Deep inputs are written as raw text: before Python 3.12, json.loads/json.dumps of 1500+
        # levels raise RecursionError in the test itself, while the helper must still answer.
        def with_raw(doc, key, raw):
            return json.dumps({**doc, key: "__RAW__"}).replace('"__RAW__"', raw)
        for depth in (65, 1500, 5000):
            with self.subTest(depth=depth):
                draft = self.root / "draft.json"
                draft.write_text(with_raw(document(), "junk", "[" * (depth - 1) + "]" * (depth - 1)), encoding="utf-8")
                code, response = self.run_raw("validate", str(draft), "--workspace", str(self.root))
                self.assertEqual((1, [{"code": "invalid_json", "path": "$", "message": "nesting is too deep"}]), (code, response["errors"]))
        doc = document(); doc["junk"] = json.loads("[" * 62 + "]" * 62)
        code, response = self.run_raw("validate", str(self.write_draft(doc)), "--workspace", str(self.root))
        self.assertEqual(["additional_property"], [e["code"] for e in response["errors"]])
        self.write_draft(document())
        (self.root / "record.json").write_text(with_raw({"id": "n2"}, "label", "[" * 1500 + "]" * 1500), encoding="utf-8")
        code, response = self.run_raw("upsert", "draft.json", "--workspace", str(self.root), "--collection", "nodes", "--record", "record.json")
        self.assertEqual((1, [{"code": "invalid_json", "path": "record", "message": "nesting is too deep"}]), (code, response["errors"]))
        self.assertFalse((self.root / "draft.json.lock").exists())
        # A library caller that skips the parse guard still gets errors, never a RecursionError.
        deep = "x"
        for _ in range(5000):
            deep = [deep]
        doc = document(); doc["title"] = deep
        self.assertIn("type", {e["code"] for e in self.validate(doc)})

    def test_publish_refuses_an_oversize_existing_artifact(self):
        # The viewer calls an artifact over 2 MiB unreadable; the helper refuses to publish over it.
        published = self.root / "workflow.mlview.json"
        big = document(); big["coverage"]["limitations"] = ["x" * 1500] * 2100
        published.write_text(json.dumps(big), encoding="utf-8")
        self.assertGreater(published.stat().st_size, artifact.MAX_DOCUMENT)
        before = published.read_bytes()
        second = document(); second["revision"] = {"id": "r2", "parent": "r1"}
        result = self.run_cli("publish", second)
        self.assertEqual([{"code": "published_invalid", "path": "workflow.mlview.json", "message": "existing artifact exceeds 2097152 bytes"}], json.loads(result.stdout)["errors"])
        self.assertEqual(before, published.read_bytes())

    def test_publish_refuses_an_artifact_without_a_valid_revision_id(self):
        # Consistent published_invalid, never an overwrite or an impossible revision_conflict.
        published = self.root / "workflow.mlview.json"
        for revision in ({"id": None}, {"id": 5}, {"id": "bad id"}, {}, None, "r1"):
            with self.subTest(revision=revision):
                existing = document(); existing["revision"] = revision
                published.write_text(json.dumps(existing), encoding="utf-8")
                before = published.read_bytes()
                result = self.run_cli("publish", document())
                self.assertEqual([{"code": "published_invalid", "path": "workflow.mlview.json", "message": "existing artifact has no valid revision.id"}], json.loads(result.stdout)["errors"])
                self.assertEqual(before, published.read_bytes())
        published.write_text("[" * 100 + "]" * 100, encoding="utf-8")
        self.assertEqual("existing artifact is invalid", json.loads(self.run_cli("publish", document()).stdout)["errors"][0]["message"])

    def test_nan_and_infinity_are_not_json_in_an_artifact_or_a_draft(self):
        # json.loads accepts NaN, Infinity and -Infinity; the viewer's JSON.parse does
        # not, and refuses Refine saying this helper will not publish over such a file.
        self.assertEqual(0, self.run_cli("publish", document()).returncode)
        published = self.root / "workflow.mlview.json"
        valid = published.read_text(encoding="utf-8")
        second = document(); second["revision"] = {"id": "r2", "parent": "r1"}
        for constant in ("NaN", "Infinity", "-Infinity"):
            with self.subTest(artifact=constant):
                published.write_text(valid.replace("{", '{"x": ' + constant + ",", 1), encoding="utf-8")
                before = published.read_bytes()
                result = self.run_cli("publish", second)
                self.assertEqual(1, result.returncode)
                self.assertEqual([{"code": "published_invalid", "path": "workflow.mlview.json", "message": "existing artifact is invalid"}], json.loads(result.stdout)["errors"])
                self.assertEqual(before, published.read_bytes())
            with self.subTest(draft=constant):
                draft = self.root / "draft.json"
                draft.write_text(json.dumps(document()).replace('"line": 1', '"line": ' + constant, 1), encoding="utf-8")
                code, response = self.run_raw("validate", str(draft), "--workspace", str(self.root))
                self.assertEqual((1, [{"code": "invalid_json", "path": "$", "message": f"{constant} is not valid JSON"}]), (code, response["errors"]))
        with self.assertRaises(ValueError):
            artifact._parse(b'{"x": NaN}')

    def test_aliases_of_mlview_files_are_never_fingerprinted(self):
        # A symlink or hard link to the artifact is an MLView file under another name.
        self.assertEqual(0, self.run_cli("publish", document()).returncode)
        published = self.root / "workflow.mlview.json"
        links = []
        try:
            os.symlink("workflow.mlview.json", self.root / "notes.json"); links.append("notes.json")
        except (OSError, NotImplementedError):
            pass
        try:
            os.link(published, self.root / "copy.json"); links.append("copy.json")
        except (OSError, NotImplementedError):
            pass
        if not links:
            self.skipTest("links are unavailable here")
        second = document(); second["revision"] = {"id": "r2", "parent": "r1"}
        second["coverage"]["inspectedFiles"] += links
        result = self.run_cli("publish", second)
        response = json.loads(result.stdout)
        self.assertEqual(0, result.returncode, response)
        self.assertEqual([f"coverage.inspectedFiles[{1 + i}]" for i in range(len(links))], [w["path"] for w in response["warnings"]])
        self.assertEqual({"excluded_inspected"}, {w["code"] for w in response["warnings"]})
        self.assertEqual(["train.py"], sorted(json.loads(published.read_text(encoding="utf-8"))["verification"]["files"]))
        # The published revision is not immediately stale.
        code, response = self.run_raw("validate", "workflow.mlview.json", "--workspace", str(self.root))
        self.assertEqual((0, []), (code, response["errors"]))
        if "notes.json" in links:
            self.assertEqual({"excluded_evidence"}, self.codes(document("notes.json", "{")))

    def test_published_at_accepts_any_fraction_length_on_every_python(self):
        # fromisoformat accepts only 3 or 6 fraction digits before Python 3.11, so the check must
        # not depend on it. Pre311Datetime imitates that parser, to show it on any interpreter.
        class Pre311Datetime(artifact.datetime):
            @classmethod
            def fromisoformat(cls, value):
                fraction = value.split(".", 1)[1].rstrip("Z").split("+")[0].split("-")[0] if "." in value else ""
                if fraction and len(fraction) not in (3, 6): raise ValueError("pre-3.11 fraction rule")
                return artifact.datetime.fromisoformat(value)
        for value in ("2026-09-25T00:00:00.5Z", "2026-09-25T00:00:00.12Z", "2026-09-25T00:00:00.1234Z", "2026-09-25T00:00:00.1234567+01:00"):
            with self.subTest(value=value), mock.patch.object(artifact, "datetime", Pre311Datetime):
                doc = document(); doc["verification"] = {"files": {}, "publishedAt": value}
                self.assertEqual(set(), self.codes(doc))
        for value in ("0000-01-01T00:00:00Z", "2026-09-25T00:00:00+24:00", "２026-09-25T00:00:00Z", "2026-09-25T00:00:00Z\n", "2026-02-30T00:00:00Z"):
            with self.subTest(value=value):
                doc = document(); doc["verification"] = {"files": {}, "publishedAt": value}
                self.assertEqual({"format"}, self.codes(doc))

    def test_published_at_profile_is_stricter_than_rfc3339(self):
        # The publishedAt profile (conformance shape-016 to shape-018): uppercase T and Z only, no leap
        # second, any fraction length; the schema layer and the extension share this profile.
        for value, valid in (("2026-09-25T10:00:00.123456789Z", True), ("2026-09-25T10:00:00z", False),
                             ("2026-09-25t10:00:00Z", False), ("2026-06-30T23:59:60Z", False),
                             ("2026-09-25T10:00:00+05:59", True), ("2026-09-25T10:00:00+05:60", False)):
            with self.subTest(value=value):
                doc = document(); doc["verification"] = {"files": {}, "publishedAt": value}
                self.assertEqual(set() if valid else {"format"}, self.codes(doc))

    @unittest.skipIf(os.name == "nt", "symlinks need privileges on Windows")
    def test_publish_rejects_direct_and_boomerang_symlink_outputs(self):
        expected = [{"code": "output_path", "path": "--output",
                     "message": "must stay within the workspace and must not traverse or overwrite a symbolic link"}]
        # Direct symlink to a project file inside the workspace must not be overwritten.
        direct = self.root / "direct.mlview.json"
        direct.symlink_to(self.root / "train.py")
        before = (self.root / "train.py").read_bytes()
        result = self.run_cli("publish", document(), output="direct.mlview.json")
        self.assertEqual(1, result.returncode)
        self.assertEqual(expected, json.loads(result.stdout)["errors"])
        self.assertEqual(before, (self.root / "train.py").read_bytes())
        self.assertFalse((self.root / "direct.mlview.json.lock").exists())

        # Symlinked ancestor inside the workspace is rejected before mkdir or lock creation.
        real_dir = self.root / "real"
        real_dir.mkdir()
        (self.root / "alias").symlink_to(real_dir, target_is_directory=True)
        result = self.run_cli("publish", document(), output="alias/nested/workflow.mlview.json")
        self.assertEqual(1, result.returncode)
        self.assertEqual(expected, json.loads(result.stdout)["errors"])
        self.assertEqual([], list(real_dir.iterdir()))

        # Boomerang symlink that leaves the workspace and points back inside is rejected.
        with tempfile.TemporaryDirectory() as outside_dir:
            outside = Path(outside_dir)
            (outside / "back").symlink_to(real_dir, target_is_directory=True)
            (self.root / "hop").symlink_to(outside, target_is_directory=True)
            result = self.run_cli("publish", document(), output="hop/back/workflow.mlview.json")
            self.assertEqual(1, result.returncode)
            self.assertEqual(expected, json.loads(result.stdout)["errors"])
            self.assertEqual([], list(real_dir.iterdir()))

    def test_cited_file_is_hashed_once_across_many_evidence_records(self):
        (self.root / "train.py").write_text("".join(f"line_{i} = {i}\n" for i in range(40)), encoding="utf-8")
        doc = document()
        doc["evidence"] = [{"id": f"ev{i}", "file": "train.py", "line": i + 1, "endLine": i + 1, "quote": f"line_{i} = {i}"} for i in range(40)]
        doc["nodes"][0]["evidence"] = ["ev0"]
        expected_digest = hashlib.sha256((self.root / "train.py").read_bytes()).hexdigest()
        with mock.patch.object(artifact.hashlib, "sha256", wraps=hashlib.sha256) as spy:
            errors, hashes = artifact.validate(doc, self.root)
        self.assertEqual([], errors)
        self.assertEqual(expected_digest, hashes["train.py"])
        self.assertEqual(1, spy.call_count)

    def test_cleanup_oserror_preserves_single_json_stdout_contract(self):
        draft = self.write_draft(document())
        real_unlink = Path.unlink
        def failing_lock_unlink(path, *args, **kwargs):
            if path.name.endswith(".lock"):
                raise PermissionError("locked by external handle")
            return real_unlink(path, *args, **kwargs)
        with mock.patch.object(Path, "unlink", failing_lock_unlink):
            code, response = self.run_main("publish", str(draft), "--workspace", str(self.root))
        self.assertEqual(0, code)
        self.assertTrue(response["ok"])
        self.assertTrue((self.root / "workflow.mlview.json").is_file())
        (self.root / "workflow.mlview.json.lock").unlink(missing_ok=True)

        record = {"id": "n", "label": "Updated", "phase": "p", "basis": "observed", "evidence": ["ev"]}
        (self.root / "record.json").write_text(json.dumps(record), encoding="utf-8")
        with mock.patch.object(Path, "unlink", failing_lock_unlink):
            code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root), "--collection", "nodes", "--record", "record.json")
        self.assertEqual(0, code)
        self.assertTrue(response["ok"])
        (self.root / "draft.json.lock").unlink(missing_ok=True)

    def test_upsert_detects_duplicate_ids_in_existing_collection(self):
        doc = document()
        doc["nodes"].append({"id": "n", "label": "Duplicate", "phase": "p", "basis": "observed", "evidence": ["ev"]})
        draft = self.write_draft(doc)
        replacement = {"id": "n2", "label": "New", "phase": "p", "basis": "observed", "evidence": ["ev"]}
        stdout = StringIO()
        with mock.patch.object(artifact, "validate", return_value=([], {})), redirect_stdout(stdout):
            code = artifact._upsert_draft(draft, "nodes", replacement, self.root)
        self.assertEqual(1, code)
        self.assertEqual("checkpoint_invalid", json.loads(stdout.getvalue())["errors"][0]["code"])

    def test_join_relative_preserves_embedded_windows_drive_segments(self):
        for root in (PureWindowsPath("C:/Users/me/workspace"), PureWindowsPath("//server/share/workspace")):
            for rel in ("a/C:../train.py", "sub/C:train.py", "sub/D:train.py"):
                with self.subTest(root=str(root), rel=rel):
                    joined = artifact._join_relative(root, rel)
                    self.assertEqual(root.parts + tuple(rel.split("/")), joined.parts)

    @unittest.skipUnless(os.name == "nt", "Windows drive-segment resolution check is Windows-only")
    def test_windows_embedded_drive_segments_do_not_bypass_paths(self):
        (self.root / "a").mkdir()
        (self.root / "sub").mkdir()
        (self.root / "sub/train.py").write_text("def train():\n    pass\n", encoding="utf-8")
        for rel in ("a/C:../train.py", "sub/C:train.py"):
            with self.subTest(rel=rel):
                errors = self.validate(document(file=rel))
                self.assertIn("path_outside_workspace", {e["code"] for e in errors})
                code, response = self.run_main("excerpt", rel, "--lines", "1", "--workspace", str(self.root))
                self.assertEqual(1, code)
                self.assertFalse(response["ok"])
        result = self.run_cli("publish", document(), output="a/C:../workflow.mlview.json")
        self.assertEqual(1, result.returncode)
        self.assertFalse((self.root / "workflow.mlview.json").exists())

    def test_unsafe_output_path_detects_ntfs_junction_and_reparse_tags(self):
        out_dir = self.root / "linked"
        out_dir.mkdir()
        mount_stat = mock.Mock(st_mode=stat.S_IFDIR, st_reparse_tag=0xA0000003)
        cloud_stat = mock.Mock(st_mode=stat.S_IFDIR, st_reparse_tag=0x9000001A)
        with mock.patch.object(artifact.os, "name", "nt"), \
             mock.patch.object(artifact.os, "lstat", return_value=mount_stat):
            self.assertTrue(artifact._is_link(out_dir))
        with mock.patch.object(artifact.os, "name", "nt"), \
             mock.patch.object(artifact.os, "lstat", return_value=cloud_stat):
            self.assertFalse(artifact._is_link(out_dir))
        with mock.patch.object(artifact, "_is_link", side_effect=lambda p: p == out_dir):
            self.assertTrue(artifact._unsafe_output_path(PurePosixPath("linked/workflow.mlview.json"), self.root))

    @unittest.skipUnless(os.name == "nt", "NTFS directory junctions are Windows-only")
    def test_publish_rejects_windows_junction_output_ancestor(self):
        with tempfile.TemporaryDirectory() as outside:
            junction = self.root / "linked"
            subprocess.run(["cmd", "/c", "mklink", "/J", str(junction), outside], check=True, capture_output=True)
            try:
                result = self.run_cli("publish", document(), output="linked/workflow.mlview.json")
                self.assertEqual(1, result.returncode)
                self.assertEqual("output_path", json.loads(result.stdout)["errors"][0]["code"])
                self.assertEqual([], list(Path(outside).iterdir()))
            finally:
                os.rmdir(junction)

    def test_input_and_draft_paths_reject_nul_and_nonabsolute_leading_slash(self):
        for bad in ("draft\0.json", "/draft\0.json"):
            p = artifact.Problems()
            self.assertIsNone(artifact._input_path(bad, self.root, p))
            self.assertEqual(["draft_path"], [item["code"] for item in p.items])
            p2 = artifact.Problems()
            self.assertIsNone(artifact._draft_path(bad, self.root, p2))
            self.assertEqual(["draft_path"], [item["code"] for item in p2.items])
        code, response = self.run_main("validate", "draft\0.json", "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual(["draft_path"], [item["code"] for item in response["errors"]])

        with mock.patch.object(artifact, "Path", PureWindowsPath):
            p = artifact.Problems()
            self.assertIsNone(artifact._input_path("/draft.json", PureWindowsPath("C:/ws"), p))
            self.assertEqual(["draft_path"], [item["code"] for item in p.items])
            p2 = artifact.Problems()
            self.assertIsNone(artifact._draft_path("/draft.json", PureWindowsPath("C:/ws"), p2))
            self.assertEqual(["draft_path"], [item["code"] for item in p2.items])

    def test_publish_rechecks_output_safety_before_replace(self):
        draft = self.write_draft(document())
        calls = 0
        real_unsafe = artifact._unsafe_output_path
        def turn_unsafe_late(output_arg, root):
            nonlocal calls
            calls += 1
            # Pass initial checks; simulate a link swapped in before os.replace.
            if calls >= 4:
                return True
            return real_unsafe(output_arg, root)
        with mock.patch.object(artifact, "_unsafe_output_path", side_effect=turn_unsafe_late):
            code, response = self.run_main("publish", str(draft), "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual("output_path", response["errors"][0]["code"])
        self.assertFalse((self.root / "workflow.mlview.json").exists())

    def test_validate_caches_read_failures_and_deduplicates_aliases_by_identity(self):
        # 1. Repeated citations to a non-UTF-8 file read the file once while reporting each record.
        bad = self.root / "bad.py"
        bad.write_bytes(b"\xff\xfe\x00invalid-utf8")
        doc_bad = document()
        doc_bad["evidence"] = [
            {"id": f"eb-{i}", "file": "bad.py", "line": 1, "endLine": 1, "quote": "x"}
            for i in range(25)
        ]
        doc_bad["nodes"][0]["evidence"] = [f"eb-{i}" for i in range(25)]
        doc_bad["coverage"]["inspectedFiles"] = []
        read_calls = 0
        real_read = artifact._read_source
        def counting_read(path):
            nonlocal read_calls
            read_calls += 1
            return real_read(path)
        with mock.patch.object(artifact, "_read_source", side_effect=counting_read):
            errors, _hashes = artifact.validate(doc_bad, self.root)
        self.assertEqual(1, read_calls)
        self.assertEqual(25, sum(1 for e in errors if e["code"] == "source_encoding"))

        # 2. Symlink aliases to the same source file read, decode, and hash once while preserving all lexical keys.
        alias_dir = self.root / "aliases"
        alias_dir.mkdir()
        target = self.root / "train.py"
        aliases = ["train.py"]
        for i in range(4):
            link = alias_dir / f"alias_{i}.py"
            try:
                link.symlink_to(target)
            except OSError as exc:
                self.skipTest(f"symlink creation unavailable: {exc}")
            aliases.append(f"aliases/alias_{i}.py")
        doc_alias = document()
        doc_alias["evidence"] = [
            {"id": f"ea-{i}", "file": rel, "line": 1, "endLine": 1, "quote": "def train():"}
            for i, rel in enumerate(aliases)
        ]
        doc_alias["nodes"][0]["evidence"] = [f"ea-{i}" for i in range(len(aliases))]
        doc_alias["coverage"]["inspectedFiles"] = []
        read_calls = 0
        with mock.patch.object(artifact, "_read_source", side_effect=counting_read):
            errors, hashes = artifact.validate(doc_alias, self.root)
        self.assertEqual([], errors)
        self.assertEqual(1, read_calls)
        self.assertEqual(sorted(aliases), sorted(hashes.keys()))
        self.assertEqual(1, len(set(hashes.values())))

    def test_upsert_rejects_symlinked_ancestor_and_rechecks_before_replace(self):
        real_dir = self.root / "real_drafts"
        real_dir.mkdir()
        draft = real_dir / "plan.draft.json"
        draft.write_text(json.dumps(document()), encoding="utf-8")
        link_dir = self.root / "linked_drafts"
        try:
            link_dir.symlink_to(real_dir, target_is_directory=True)
        except OSError as exc:
            self.skipTest(f"symlink creation unavailable: {exc}")
        record_file = self.root / "rec.json"
        record_file.write_text(json.dumps({
            "id": "n", "label": "Updated", "phase": "p", "basis": "observed", "evidence": ["ev"],
        }), encoding="utf-8")

        code, response = self.run_main(
            "upsert", "linked_drafts/plan.draft.json",
            "--workspace", str(self.root), "--collection", "nodes", "--record", str(record_file),
        )
        self.assertEqual(1, code)
        self.assertEqual("draft_path", response["errors"][0]["code"])

        # Simulate the draft becoming unsafe right before os.replace after passing initial checks.
        calls = 0
        real_safe = artifact._safe_draft_target
        def turn_unsafe_late(target_draft, root, lexical_draft=None):
            nonlocal calls
            calls += 1
            if calls >= 2:
                return False
            return real_safe(target_draft, root, lexical_draft)
        with mock.patch.object(artifact, "_safe_draft_target", side_effect=turn_unsafe_late):
            code, response = self.run_main(
                "upsert", "real_drafts/plan.draft.json",
                "--workspace", str(self.root), "--collection", "nodes", "--record", str(record_file),
            )
        self.assertEqual(1, code)
        self.assertEqual("draft_path", response["errors"][0]["code"])
        self.assertEqual("Train", json.loads(draft.read_text(encoding="utf-8"))["nodes"][0]["label"])

    def test_validate_inspected_deduplicates_aliases_and_hashes_binary_files_once(self):
        alias_dir = self.root / "inspected_aliases"
        alias_dir.mkdir()
        raw_bin = self.root / "weights.bin"
        raw_bin.write_bytes(b"\xff\xfe\x00\x01binary-payload")
        expected_bin_hash = hashlib.sha256(raw_bin.read_bytes()).hexdigest()
        expected_train_hash = hashlib.sha256((self.root / "train.py").read_bytes()).hexdigest()

        inspected = ["weights.bin"]
        for i in range(4):
            bin_link = alias_dir / f"bin_{i}.bin"
            train_link = alias_dir / f"train_{i}.py"
            try:
                bin_link.symlink_to(raw_bin)
                train_link.symlink_to(self.root / "train.py")
            except OSError as exc:
                self.skipTest(f"symlink creation unavailable: {exc}")
            inspected.append(f"inspected_aliases/bin_{i}.bin")
            inspected.append(f"inspected_aliases/train_{i}.py")

        doc = document()
        doc["coverage"]["inspectedFiles"] = inspected

        opened: list[Path] = []
        real_open = artifact._open_regular_read
        def tracking_open(path_self, *args, **kwargs):
            opened.append(path_self.resolve())
            return real_open(path_self, *args, **kwargs)

        with mock.patch.object(artifact, "_open_regular_read", tracking_open):
            errors, hashes = artifact.validate(doc, self.root)

        self.assertEqual([], errors)
        # train.py is read once in evidence and reused across all inspected aliases; weights.bin is read once.
        self.assertEqual(1, opened.count((self.root / "train.py").resolve()))
        self.assertEqual(1, opened.count(raw_bin.resolve()))
        self.assertEqual(expected_train_hash, hashes["train.py"])
        for i in range(4):
            self.assertEqual(expected_train_hash, hashes[f"inspected_aliases/train_{i}.py"])
            self.assertEqual(expected_bin_hash, hashes[f"inspected_aliases/bin_{i}.bin"])
        self.assertEqual(expected_bin_hash, hashes["weights.bin"])

        # A non-UTF-8 file that failed evidence decoding still fingerprints raw bytes when listed in inspectedFiles.
        doc_mixed = document()
        doc_mixed["evidence"].append({"id": "ev-bin", "file": "weights.bin", "line": 1, "endLine": 1, "quote": "x"})
        doc_mixed["nodes"][0]["evidence"].append("ev-bin")
        doc_mixed["coverage"]["inspectedFiles"] = ["inspected_aliases/bin_0.bin"]
        errors_mixed, hashes_mixed = artifact.validate(doc_mixed, self.root)
        self.assertTrue(any(e["code"] == "source_encoding" for e in errors_mixed))
        self.assertEqual(expected_bin_hash, hashes_mixed["inspected_aliases/bin_0.bin"])

    def test_safe_unlink_refuses_replaced_file_or_symlink_and_unlinks_original(self):
        # 1. Original file with matching descriptor identity is removed cleanly.
        orig = self.root / ".mlview-cleanup.lock"
        fd = os.open(orig, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        orig_id = artifact._fd_identity(fd)
        os.close(fd)
        self.assertIsNotNone(orig_id)
        artifact._safe_unlink(orig, orig_id, self.root)
        self.assertFalse(orig.exists())

        # 2. If the path is replaced with a different file (new inode), _safe_unlink leaves it intact.
        lock = self.root / ".mlview-replaced.lock"
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        lock_id = artifact._fd_identity(fd)
        os.close(fd)
        other = self.root / ".mlview-other.tmp"
        other.write_text("keep", encoding="utf-8")
        os.replace(other, lock)
        artifact._safe_unlink(lock, lock_id, self.root)
        self.assertTrue(lock.exists())
        self.assertEqual("keep", lock.read_text(encoding="utf-8"))

        # 3. If the path is replaced with a symlink, _safe_unlink refuses to unlink it.
        sym = self.root / ".mlview-symlink.lock"
        target = self.root / "train.py"
        try:
            sym.symlink_to(target)
        except OSError as exc:
            self.skipTest(f"symlink creation unavailable: {exc}")
        artifact._safe_unlink(sym, lock_id, self.root)
        self.assertTrue(sym.is_symlink())
        self.assertTrue(target.exists())

    def test_read_input_reports_draft_path_for_windows_directory_permission_error(self):
        subdir = self.root / "dir_draft"
        subdir.mkdir()
        regular = self.root / "file_draft.json"
        regular.write_text("{}", encoding="utf-8")

        p_dir = artifact.Problems()
        with mock.patch.object(artifact.os, "name", "nt"), mock.patch.object(artifact, "_read_bounded", side_effect=PermissionError("Access is denied")):
            self.assertIsNone(artifact._read_input(subdir, p_dir, "draft"))
        self.assertEqual([{"code": "draft_path", "path": "draft", "message": "draft must identify a regular file"}], p_dir.items)

        p_file = artifact.Problems()
        with mock.patch.object(artifact.os, "name", "nt"), mock.patch.object(artifact, "_read_bounded", side_effect=PermissionError("Access is denied")):
            self.assertIsNone(artifact._read_input(regular, p_file, "draft"))
        self.assertEqual([{"code": "draft_io", "path": "draft", "message": "could not read the draft file"}], p_file.items)

    def test_draft_path_scans_relative_ancestors_via_join_relative_under_root(self):
        seen: list[Path] = []
        real_is_link = artifact._is_link
        def record_link(candidate: Path) -> bool:
            seen.append(candidate)
            return real_is_link(candidate)
        p = artifact.Problems()
        with mock.patch.object(artifact, "_is_link", side_effect=record_link):
            artifact._draft_path("sub/C:/plan.draft.json", self.root, p)
        self.assertEqual(
            [self.root / "sub", self.root / "sub/C:", self.root / "sub/C:/plan.draft.json"],
            seen[:3],
        )

    def write_json(self, rel, payload):
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload), encoding="utf-8")
        return path

    def test_missing_positional_path_arguments_report_structured_errors(self):
        for command in ("validate", "publish", "upsert"):
            with self.subTest(command=command):
                code, response = self.run_main(command, "--workspace", str(self.root))
                self.assertEqual(1, code)
                self.assertEqual([{"code": "arguments", "path": "draft", "message": f"{command} requires a draft path"}], response["errors"])
        code, response = self.run_main("excerpt", "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual([{"code": "arguments", "path": "file", "message": "excerpt requires a cited project file path or --batch"}], response["errors"])

    def test_excerpt_batch_reads_multiple_files_and_notebook_cells(self):
        (self.root / "train.py").write_text("import torch\ndef train(model, data):\n    loss = model(data)\n    loss.backward()\n", encoding="utf-8")
        (self.root / "eval.py").write_bytes(b"def evaluate(model):\r\n    return model.score()\r\n")
        notebook = {
            "cells": [
                {"cell_type": "markdown", "source": ["# Overview\n"]},
                {"cell_type": "code", "source": ["x = load()\n", "y = fit(x)\n", "save(y)"]},
            ],
            "metadata": {}, "nbformat": 4, "nbformat_minor": 5,
        }
        self.write_json("nb/run.ipynb", notebook)
        specs = [
            {"file": "train.py", "lines": "2-4", "id": "ev-train"},
            {"file": "train.py", "line": 1, "cell": None},
            {"file": "eval.py", "line": 1, "endLine": 2, "id": "ev-eval"},
            {"file": "eval.py", "line": 2, "endLine": None, "id": "ev-eval-ret"},
            {"file": "nb/run.ipynb", "cell": 1, "lines": "2-3", "id": "ev-nb-fit"},
            {"file": "nb/run.ipynb", "cell": 1, "line": 1, "endLine": 1},
        ]
        self.write_json(".mlview/llm/r1/excerpts.json", specs)
        before_tree = sorted(p.relative_to(self.root).as_posix() for p in self.root.rglob("*"))

        code, response = self.run_raw("excerpt", "--batch", ".mlview/llm/r1/excerpts.json", "--workspace", self.root.name, cwd=self.root.parent)
        self.assertEqual(0, code, response)
        self.assertEqual(True, response["ok"])
        self.assertEqual([], response["errors"])
        records = response["records"]
        self.assertEqual(len(specs), len(records))
        self.assertEqual("ev-train", records[0]["id"])
        self.assertEqual({"id": "ev-train", "file": "train.py", "line": 2, "endLine": 4,
                          "quote": "def train(model, data):\n    loss = model(data)\n    loss.backward()"}, records[0])
        self.assertNotIn("cell", records[1])
        self.assertEqual(artifact._default_evidence_id("train.py", None, 1, 1), records[1]["id"])
        self.assertEqual("import torch", records[1]["quote"])
        self.assertEqual("def evaluate(model):\n    return model.score()", records[2]["quote"])
        self.assertEqual({"id": "ev-eval-ret", "file": "eval.py", "line": 2, "endLine": 2, "quote": "    return model.score()"}, records[3])
        self.assertEqual({"id": "ev-nb-fit", "file": "nb/run.ipynb", "cell": 1, "line": 2, "endLine": 3, "quote": "y = fit(x)\nsave(y)"}, records[4])
        self.assertEqual(artifact._default_evidence_id("nb/run.ipynb", 1, 1, 1), records[5]["id"])
        self.assertEqual({"cell": 1, "line": 1, "endLine": 1, "quote": "x = load()"},
                         {k: records[5][k] for k in ("cell", "line", "endLine", "quote")})

        # Every emitted record validates cleanly inside a WorkflowDocument and batch is read-only.
        doc = document()
        doc["evidence"] = records
        doc["nodes"][0]["evidence"] = [record["id"] for record in records]
        doc["coverage"]["inspectedFiles"] = ["train.py", "eval.py", "nb/run.ipynb"]
        self.assertEqual([], self.validate(doc))
        self.assertEqual(before_tree, sorted(p.relative_to(self.root).as_posix() for p in self.root.rglob("*")))

    def test_excerpt_batch_caches_source_notebook_and_lines_across_entries(self):
        (self.root / "train.py").write_text("".join(f"step_{i} = {i}\n" for i in range(40)), encoding="utf-8")
        notebook = {
            "cells": [{"cell_type": "code", "source": [f"cell_line_{i} = {i}\n" for i in range(30)]}],
            "metadata": {}, "nbformat": 4, "nbformat_minor": 5,
        }
        self.write_json("flow.ipynb", notebook)
        specs = [{"file": "train.py", "line": i + 1, "endLine": i + 1} for i in range(25)]
        specs += [{"file": "flow.ipynb", "cell": 0, "lines": f"{i + 1}-{i + 2}"} for i in range(20)]
        self.write_json("batch.json", specs)

        with mock.patch.object(artifact, "_read_source", wraps=artifact._read_source) as read_source, \
             mock.patch.object(artifact, "_read_notebook", wraps=artifact._read_notebook) as read_notebook, \
             mock.patch.object(artifact, "_lines", wraps=artifact._lines) as split_lines:
            code, response = self.run_main("excerpt", "--batch", "batch.json", "--workspace", str(self.root))
        self.assertEqual(0, code, response)
        self.assertEqual(45, len(response["records"]))
        self.assertEqual(2, read_source.call_count)
        self.assertEqual(1, read_notebook.call_count)
        self.assertEqual(2, split_lines.call_count)

    def test_excerpt_batch_rejects_duplicate_explicit_and_derived_ids(self):
        (self.root / "train.py").write_text("a = 1\nb = 2\nc = 3\n", encoding="utf-8")
        # Duplicate explicit IDs.
        self.write_json("dup-explicit.json", [
            {"file": "train.py", "lines": "1", "id": "ev-dup"},
            {"file": "train.py", "lines": "2", "id": "ev-dup"},
        ])
        code, response = self.run_main("excerpt", "--batch", "dup-explicit.json", "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual([("duplicate_id", "batch[1].id")], [(e["code"], e["path"]) for e in response["errors"]])
        self.assertEqual("ev-dup", response["errors"][0]["value"])
        self.assertEqual(0, response["errors"][0]["firstIndex"])
        self.assertIn("batch[0]", response["errors"][0]["message"])

        # Duplicate derived IDs (same file and range expressed via lines and line/endLine).
        self.write_json("dup-derived.json", [
            {"file": "train.py", "lines": "1-2"},
            {"file": "train.py", "line": 1, "endLine": 2},
        ])
        code, response = self.run_main("excerpt", "--batch", "dup-derived.json", "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual([("duplicate_id", "batch[1].id")], [(e["code"], e["path"]) for e in response["errors"]])
        self.assertEqual(artifact._default_evidence_id("train.py", None, 1, 2), response["errors"][0]["value"])
        self.assertEqual(0, response["errors"][0]["firstIndex"])
        self.assertIn("batch[0]", response["errors"][0]["message"])

        # Explicit ID colliding with an earlier derived ID.
        derived = artifact._default_evidence_id("train.py", None, 1, 1)
        self.write_json("dup-mixed.json", [
            {"file": "train.py", "lines": "1"},
            {"file": "train.py", "lines": "2", "id": derived},
        ])
        code, response = self.run_main("excerpt", "--batch", "dup-mixed.json", "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual([("duplicate_id", "batch[1].id")], [(e["code"], e["path"]) for e in response["errors"]])
        self.assertEqual(derived, response["errors"][0]["value"])
        self.assertEqual(0, response["errors"][0]["firstIndex"])

    def test_excerpt_batch_validates_entries_and_collects_errors(self):
        (self.root / "train.py").write_text("a = 1\nb = 2\n", encoding="utf-8")
        self.write_json("empty.json", [])
        code, response = self.run_main("excerpt", "--batch", "empty.json", "--workspace", str(self.root))
        self.assertEqual((1, [("arguments", "batch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

        self.write_json("not-list.json", {"file": "train.py", "lines": "1"})
        code, response = self.run_main("excerpt", "--batch", "not-list.json", "--workspace", str(self.root))
        self.assertEqual((1, [("arguments", "batch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

        self.write_json("over-limit.json", [{"file": "train.py", "lines": "1", "id": f"ev-{i}"} for i in range(4)])
        with mock.patch.object(artifact, "MAX_TRACKED", 3):
            code, response = self.run_main("excerpt", "--batch", "over-limit.json", "--workspace", str(self.root))
        self.assertEqual((1, [("limit", "batch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

        self.write_json("bad-entries.json", [
            "not-an-object",
            {"file": "train.py", "lines": "1", "extra": 1},
            {"file": 123, "lines": "1"},
            {"file": "train.py", "lines": "1", "line": 1},
            {"file": "train.py", "lines": "1", "endLine": 1},
            {"file": "train.py", "lines": "bad"},
            {"file": "train.py", "line": True},
            {"file": "train.py", "line": 1, "endLine": "2"},
            {"file": "train.py", "endLine": 2},
            {"file": "train.py", "lines": "1", "cell": "0"},
            {"file": "train.py", "lines": "1", "id": "bad id"},
            {"file": "train.py", "line": 1, "endLine": 99},
            {"file": "train.py", "lines": "1", "cell": 0},
        ])
        code, response = self.run_main("excerpt", "--batch", "bad-entries.json", "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual([
            ("arguments", "batch[0]"),
            ("arguments", "batch[1]"),
            ("arguments", "batch[2].file"),
            ("arguments", "batch[3]"),
            ("arguments", "batch[4]"),
            ("arguments", "batch[5].lines"),
            ("arguments", "batch[6].line"),
            ("arguments", "batch[7].line"),
            ("arguments", "batch[8]"),
            ("arguments", "batch[9].cell"),
            ("id", "batch[10].id"),
            ("range", "batch[11].line"),
            ("unexpected_cell", "batch[12].cell"),
        ], [(e["code"], e["path"]) for e in response["errors"]])
        self.assertEqual(3, response["errors"][11]["maxLine"])

        # Absolute paths get the relative-path hint without leaking the workspace path.
        abs_target = str(self.root / "train.py")
        self.write_json("abs.json", [{"file": abs_target, "lines": "1"}])
        code, response = self.run_main("excerpt", "--batch", "abs.json", "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual("batch[0].file", response["errors"][0]["path"])
        self.assertTrue(response["errors"][0]["message"].endswith("; pass the path relative to --workspace, as evidence[].file records it"))

        # Quote limits and unpaired surrogates in notebook cells are refused like single excerpt.
        (self.root / "wide.py").write_text(("z" * 1000 + "\n") * 20, encoding="utf-8")
        (self.root / "surrogate.ipynb").write_text(
            '{"cells": [{"cell_type": "code", "source": ["x = \\"\\ud800\\"\\n"]}], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}',
            encoding="utf-8",
        )
        self.write_json("limits.json", [
            {"file": "wide.py", "lines": "1-17"},
            {"file": "surrogate.ipynb", "cell": 0, "line": 1},
        ])
        code, response = self.run_main("excerpt", "--batch", "limits.json", "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual([("limit", "batch[0].lines"), ("text_encoding", "batch[1].line")],
                         [(e["code"], e["path"]) for e in response["errors"]])

    def test_excerpt_batch_rejects_incompatible_flags_and_unsafe_batch_files(self):
        self.write_json("batch.json", [{"file": "train.py", "lines": "1"}])
        for extra in (["train.py"], ["--lines", "1"], ["--cell", "0"], ["--id", "ev-x"]):
            with self.subTest(extra=extra):
                code, response = self.run_main("excerpt", *extra, "--batch", "batch.json", "--workspace", str(self.root))
                self.assertEqual(1, code)
                self.assertEqual([("arguments", "--batch")], [(e["code"], e["path"]) for e in response["errors"]])

        # Missing batch file.
        code, response = self.run_main("excerpt", "--batch", "missing.json", "--workspace", str(self.root))
        self.assertEqual((1, [("draft_not_found", "batch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

        # Outside-workspace batch file.
        outside = self.root.parent / (self.root.name + "-batch-outside.json")
        outside.write_text(json.dumps([{"file": "train.py", "lines": "1"}]), encoding="utf-8")
        try:
            code, response = self.run_main("excerpt", "--batch", str(outside), "--workspace", str(self.root))
            self.assertEqual((1, [("draft_path", "batch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))
            self.assertNotIn(str(outside), json.dumps(response))
        finally:
            outside.unlink()

        # Symlink batch file and symlinked ancestor directory.
        link = self.root / "linked-batch.json"
        try:
            link.symlink_to(self.root / "batch.json")
        except OSError as exc:
            self.skipTest(f"symlink creation unavailable: {exc}")
        code, response = self.run_main("excerpt", "--batch", "linked-batch.json", "--workspace", str(self.root))
        self.assertEqual((1, [("draft_path", "batch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

        real_dir = self.root / "real_batches"
        real_dir.mkdir()
        (real_dir / "b.json").write_text(json.dumps([{"file": "train.py", "lines": "1"}]), encoding="utf-8")
        (self.root / "sym_batches").symlink_to(real_dir, target_is_directory=True)
        code, response = self.run_main("excerpt", "--batch", "sym_batches/b.json", "--workspace", str(self.root))
        self.assertEqual((1, [("draft_path", "batch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

    def test_upsert_patch_applies_all_collections_atomically_with_cross_references(self):
        (self.root / "train.py").write_text("def train():\n    loss = compute()\n    return loss\n", encoding="utf-8")
        (self.root / "eval.py").write_text("def evaluate(model):\n    return model.score()\n", encoding="utf-8")
        doc = document()
        doc["verification"] = {"files": {"train.py": "0" * 64}, "publishedAt": "2026-09-18T12:00:00Z"}
        draft = self.write_draft(doc, ".mlview/llm/r1/draft.json")
        patch = {
            "findings": {
                "id": "f-eval",
                "title": "Evaluation score depends on model state",
                "message": "evaluate reads model.score() directly",
                "severity": "low",
                "nodeIds": ["n-eval"],
                "edgeIds": ["e-train-eval"],
                "basis": "inferred",
                "evidence": ["ev-eval"],
            },
            "edges": [
                {
                    "id": "e-train-eval",
                    "source": "n",
                    "target": "n-eval",
                    "label": "evaluates trained model",
                    "kind": "control",
                    "basis": "observed",
                    "evidence": ["ev-loss", "ev-eval"],
                }
            ],
            "nodes": [
                {"id": "n", "label": "Train model", "phase": "p", "basis": "observed", "evidence": ["ev", "ev-loss"]},
                {"id": "n-eval", "label": "Evaluate model", "phase": "p-eval", "basis": "observed", "evidence": ["ev-eval"]},
            ],
            "evidence": [
                {"id": "ev-loss", "file": "train.py", "line": 2, "endLine": 2, "quote": "    loss = compute()"},
                {"id": "ev-eval", "file": "eval.py", "line": 1, "endLine": 2, "quote": "def evaluate(model):\n    return model.score()"},
            ],
            "phases": [
                {"id": "p", "label": "Training"},
                {"id": "p-eval", "label": "Evaluation"},
            ],
        }
        self.write_json(".mlview/llm/r1/patch.json", patch)

        code, response = self.run_raw(
            "upsert", ".mlview/llm/r1/draft.json",
            "--workspace", self.root.name,
            "--patch", ".mlview/llm/r1/patch.json",
            cwd=self.root.parent,
        )
        self.assertEqual(0, code, response)
        self.assertEqual({
            "ok": True,
            "errors": [],
            "draft": ".mlview/llm/r1/draft.json",
            "collections": {
                "phases": [{"id": "p", "action": "replaced"}, {"id": "p-eval", "action": "inserted"}],
                "evidence": [{"id": "ev-loss", "action": "inserted"}, {"id": "ev-eval", "action": "inserted"}],
                "nodes": [{"id": "n", "action": "replaced"}, {"id": "n-eval", "action": "inserted"}],
                "edges": [{"id": "e-train-eval", "action": "inserted"}],
                "findings": [{"id": "f-eval", "action": "inserted"}],
            },
            "records": [
                {"collection": "phases", "id": "p", "action": "replaced"},
                {"collection": "phases", "id": "p-eval", "action": "inserted"},
                {"collection": "evidence", "id": "ev-loss", "action": "inserted"},
                {"collection": "evidence", "id": "ev-eval", "action": "inserted"},
                {"collection": "nodes", "id": "n", "action": "replaced"},
                {"collection": "nodes", "id": "n-eval", "action": "inserted"},
                {"collection": "edges", "id": "e-train-eval", "action": "inserted"},
                {"collection": "findings", "id": "f-eval", "action": "inserted"},
            ],
        }, response)
        edited = json.loads(draft.read_text(encoding="utf-8"))
        self.assertNotIn("verification", edited)
        self.assertEqual(["p", "p-eval"], [item["id"] for item in edited["phases"]])
        self.assertEqual("Training", edited["phases"][0]["label"])
        self.assertEqual(["ev", "ev-loss", "ev-eval"], [item["id"] for item in edited["evidence"]])
        self.assertEqual(["n", "n-eval"], [item["id"] for item in edited["nodes"]])
        self.assertEqual(["e-train-eval"], [item["id"] for item in edited["edges"]])
        self.assertEqual(["f-eval"], [item["id"] for item in edited["findings"]])
        self.assertEqual([], self.validate(edited))
        self.assertFalse((draft.with_name(draft.name + ".lock")).exists())

    def test_upsert_patch_reports_warnings_and_rolls_back_on_validation_error(self):
        draft = self.write_draft(document())
        before = draft.read_bytes()

        # Validation failure (bad quote and dangling reference) leaves draft bytes untouched.
        self.write_json("bad-patch.json", {
            "evidence": [{"id": "ev-bad", "file": "train.py", "line": 1, "endLine": 1, "quote": "wrong"}],
            "nodes": [{"id": "n2", "label": "N2", "phase": "missing-phase", "basis": "observed", "evidence": ["ev-bad"]}],
        })
        code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root), "--patch", "bad-patch.json")
        self.assertEqual(1, code)
        codes = {e["code"] for e in response["errors"]}
        self.assertTrue({"quote_mismatch", "reference"} <= codes, response)
        self.assertEqual(before, draft.read_bytes())
        self.assertFalse(any(self.root.glob(".mlview-draft-*.tmp")))
        self.assertFalse((self.root / "draft.json.lock").exists())

        # Valid patch that introduces a hygiene warning includes warnings in output.
        self.write_json("warn-patch.json", {
            "evidence": {"id": "ev-unused", "file": "train.py", "line": 2, "endLine": 2, "quote": "    pass"},
        })
        code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root), "--patch", "warn-patch.json")
        self.assertEqual(0, code, response)
        self.assertEqual(["unreferenced_evidence"], [w["code"] for w in response["warnings"]])

    def test_upsert_patch_rejects_invalid_shape_keys_duplicates_and_incompatible_flags(self):
        draft = self.write_draft(document())
        before = draft.read_bytes()
        self.write_json("patch.json", {"phases": {"id": "p", "label": "Updated"}})

        # Incompatible CLI flags.
        for extra in (["--collection", "nodes"], ["--record", "patch.json"], ["--collection", "nodes", "--record", "patch.json"]):
            with self.subTest(extra=extra):
                code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root), "--patch", "patch.json", *extra)
                self.assertEqual((1, [("arguments", "--patch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

        # Missing both --patch and --collection/--record.
        code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root))
        self.assertEqual((1, [("arguments", "$")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

        # Empty object, non-object, unknown collection keys.
        for payload in ({}, [], "phases", {"title": "New"}, {"nodes": [{"id": "n"}], "coverage": {}}):
            with self.subTest(payload=payload):
                self.write_json("bad.json", payload)
                code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root), "--patch", "bad.json")
                self.assertEqual((1, [("arguments", "patch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))
                self.assertEqual(before, draft.read_bytes())

        # Empty collection array, invalid record entries, and duplicate IDs inside a collection.
        self.write_json("bad-records.json", {
            "phases": [],
            "evidence": "not-an-object",
            "nodes": [
                {"id": "n2", "label": "First", "phase": "p", "basis": "observed", "evidence": ["ev"]},
                {"label": "Missing ID"},
                {"id": "n2", "label": "Dup", "phase": "p", "basis": "observed", "evidence": ["ev"]},
            ],
            "edges": {"id": "bad id"},
        })
        code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root), "--patch", "bad-records.json")
        self.assertEqual(1, code)
        self.assertEqual([
            ("record", "patch.phases"),
            ("record", "patch.evidence.id"),
            ("record", "patch.nodes[1].id"),
            ("record", "patch.nodes[2].id"),
            ("record", "patch.edges.id"),
        ], [(e["code"], e["path"]) for e in response["errors"]])
        self.assertEqual(before, draft.read_bytes())

    def test_upsert_patch_guards_published_lock_conflict_checkpoint_and_symlinks(self):
        # 1. Published artifact refusal (including uppercase spelling).
        self.assertEqual(0, self.run_cli("publish", document(), output="Diagram.MLVIEW.JSON").returncode)
        published = self.root / "Diagram.MLVIEW.JSON"
        pub_before = published.read_bytes()
        self.write_json("patch.json", {"phases": {"id": "p", "label": "Changed"}})
        code, response = self.run_main("upsert", "Diagram.MLVIEW.JSON", "--workspace", str(self.root), "--patch", "patch.json")
        self.assertEqual((1, "published_target"), (code, response["errors"][0]["code"]))
        self.assertEqual(pub_before, published.read_bytes())
        self.assertFalse((self.root / "Diagram.MLVIEW.JSON.lock").exists())

        # 2. Existing lock refusal.
        draft = self.write_draft(document())
        before = draft.read_bytes()
        lock = self.root / "draft.json.lock"
        lock.write_text("", encoding="utf-8")
        code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root), "--patch", "patch.json")
        self.assertEqual((1, "draft_locked"), (code, response["errors"][0]["code"]))
        self.assertTrue(lock.exists())
        self.assertEqual(before, draft.read_bytes())
        lock.unlink()

        # 3. Concurrent non-cooperating draft modification conflict.
        changed = document(); changed["title"] = "External patch race"
        real_validate = artifact.validate
        calls = 0
        def race_validate(doc, root, **kwargs):
            nonlocal calls
            calls += 1
            res = real_validate(doc, root, **kwargs)
            if calls == 2:
                draft.write_text(json.dumps(changed), encoding="utf-8")
            return res
        stdout = StringIO()
        with mock.patch.object(artifact, "validate", side_effect=race_validate), redirect_stdout(stdout):
            code = artifact._upsert_patch_draft(draft, {"phases": {"id": "p", "label": "Updated"}}, self.root)
        self.assertEqual(1, code)
        self.assertEqual("draft_conflict", json.loads(stdout.getvalue())["errors"][0]["code"])
        self.assertEqual("External patch race", json.loads(draft.read_text(encoding="utf-8"))["title"])
        self.assertFalse(any(self.root.glob(".mlview-draft-*.tmp")))

        # 4. Invalid checkpoint and duplicate IDs in existing collection.
        bad_doc = document(); bad_doc["nodes"][0]["phase"] = "missing"
        self.write_draft(bad_doc, "bad.draft.json")
        code, response = self.run_main("upsert", "bad.draft.json", "--workspace", str(self.root), "--patch", "patch.json")
        self.assertEqual((1, "checkpoint_invalid"), (code, response["errors"][0]["code"]))

        dup_doc = document()
        dup_doc["nodes"].append({"id": "n", "label": "Dup", "phase": "p", "basis": "observed", "evidence": ["ev"]})
        dup_draft = self.write_draft(dup_doc, "dup.draft.json")
        stdout = StringIO()
        with mock.patch.object(artifact, "validate", return_value=([], {})), redirect_stdout(stdout):
            code = artifact._upsert_patch_draft(dup_draft, {"nodes": {"id": "n2", "label": "New", "phase": "p", "basis": "observed", "evidence": ["ev"]}}, self.root)
        self.assertEqual(1, code)
        self.assertEqual("checkpoint_invalid", json.loads(stdout.getvalue())["errors"][0]["code"])

        # 5. Outside-workspace, missing, and invalid-JSON patch files.
        draft = self.write_draft(document())
        code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root), "--patch", "missing-patch.json")
        self.assertEqual((1, [("draft_not_found", "patch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))
        (self.root / "bad-json-patch.json").write_text('{"phases": ', encoding="utf-8")
        code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root), "--patch", "bad-json-patch.json")
        self.assertEqual((1, [("invalid_json", "patch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))
        outside = self.root.parent / (self.root.name + "-outside-patch.json")
        outside.write_text(json.dumps({"phases": {"id": "p", "label": "X"}}), encoding="utf-8")
        try:
            code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root), "--patch", str(outside))
            self.assertEqual((1, [("draft_path", "patch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))
            self.assertNotIn(str(outside), json.dumps(response))
        finally:
            outside.unlink()

        # 6. Symlink guards on draft target, patch file, and late _safe_draft_target check.
        sym_patch = self.root / "sym-patch.json"
        try:
            sym_patch.symlink_to(self.root / "patch.json")
        except OSError as exc:
            self.skipTest(f"symlink creation unavailable: {exc}")
        code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root), "--patch", "sym-patch.json")
        self.assertEqual((1, [("draft_path", "patch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

        sym_draft = self.root / "sym-draft.json"
        sym_draft.symlink_to(draft)
        code, response = self.run_main("upsert", "sym-draft.json", "--workspace", str(self.root), "--patch", "patch.json")
        self.assertEqual((1, [("draft_path", "draft")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

        safe_calls = 0
        real_safe = artifact._safe_draft_target
        def turn_unsafe_late(target_draft, root, lexical_draft=None):
            nonlocal safe_calls
            safe_calls += 1
            if safe_calls >= 2:
                return False
            return real_safe(target_draft, root, lexical_draft)
        with mock.patch.object(artifact, "_safe_draft_target", side_effect=turn_unsafe_late):
            code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root), "--patch", "patch.json")
        self.assertEqual((1, [("draft_path", "draft")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))
        self.assertEqual("Train", json.loads(draft.read_text(encoding="utf-8"))["phases"][0]["label"])

    def test_excerpt_and_batch_handle_huge_line_numbers_without_internal_error(self):
        (self.root / "train.py").write_text("a = 1\nb = 2\n", encoding="utf-8")
        huge = "9" * 5000
        zeros = "0" * 5000

        code, response = self.run_main("excerpt", "train.py", "--lines", f"1-{huge}", "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual([("range", "--lines")], [(e["code"], e["path"]) for e in response["errors"]])
        self.assertEqual(3, response["errors"][0]["maxLine"])

        self.write_json("huge-batch.json", [
            {"file": "train.py", "lines": huge},
            {"file": "train.py", "lines": zeros},
            {"file": "train.py", "lines": "bad"},
        ])
        code, response = self.run_main("excerpt", "--batch", "huge-batch.json", "--workspace", str(self.root))
        self.assertEqual(1, code)
        self.assertEqual([
            ("range", "batch[0].lines"),
            ("range", "batch[1].lines"),
            ("arguments", "batch[2].lines"),
        ], [(e["code"], e["path"]) for e in response["errors"]])
        self.assertEqual(3, response["errors"][0]["maxLine"])
        self.assertEqual(3, response["errors"][1]["maxLine"])

        # Direct _default_evidence_id call with huge line numbers still returns a valid <=128-char ID.
        bounded_id = artifact._default_evidence_id("train.py", 0, 1, 10**130)
        self.assertLessEqual(len(bounded_id), 128)
        self.assertIsNotNone(artifact.ID_RE.fullmatch(bounded_id))

    def test_posix_fifo_inputs_and_outputs_fail_without_blocking(self):
        if os.name == "nt" or not hasattr(os, "mkfifo"):
            self.skipTest("POSIX mkfifo unavailable")
        draft_fifo = self.root / "draft.fifo.json"
        output_fifo = self.root / "pipe.mlview.json"
        os.mkfifo(draft_fifo)
        os.mkfifo(output_fifo)

        for command in ("validate", "publish"):
            with self.subTest(command=command):
                proc = subprocess.run(
                    [sys.executable, str(HELPER), command, str(draft_fifo), "--workspace", str(self.root)],
                    capture_output=True, text=True, timeout=5,
                )
                self.assertEqual(1, proc.returncode, proc.stdout)
                response = json.loads(proc.stdout)
                self.assertEqual([("draft_path", "draft")], [(e["code"], e["path"]) for e in response["errors"]])

        # A symlink pointing to a regular draft file remains accepted by validate, while a symlink to a FIFO is refused.
        valid_draft = self.write_draft(document(), "valid.draft.json")
        sym_regular = self.root / "sym-valid.draft.json"
        sym_fifo = self.root / "sym-fifo.draft.json"
        sym_regular.symlink_to(valid_draft)
        sym_fifo.symlink_to(draft_fifo)
        code, response = self.run_main("validate", str(sym_regular), "--workspace", str(self.root))
        self.assertEqual(0, code, response)
        proc = subprocess.run(
            [sys.executable, str(HELPER), "validate", str(sym_fifo), "--workspace", str(self.root)],
            capture_output=True, text=True, timeout=5,
        )
        self.assertEqual(1, proc.returncode, proc.stdout)
        self.assertEqual([("draft_path", "draft")], [(e["code"], e["path"]) for e in json.loads(proc.stdout)["errors"]])

        # Existing FIFO at --output exits immediately with published_invalid and leaves no stale lock.
        proc = subprocess.run(
            [sys.executable, str(HELPER), "publish", str(valid_draft), "--workspace", str(self.root), "--output", "pipe.mlview.json"],
            capture_output=True, text=True, timeout=5,
        )
        self.assertEqual(1, proc.returncode, proc.stdout)
        response = json.loads(proc.stdout)
        self.assertEqual([("published_invalid", "pipe.mlview.json")], [(e["code"], e["path"]) for e in response["errors"]])
        self.assertFalse((self.root / "pipe.mlview.json.lock").exists())

        # nofollow=True rejects a symlink directly at open time (closing TOCTOU windows).
        p = artifact.Problems()
        self.assertIsNone(artifact._read_input(sym_regular, p, "patch", nofollow=True))
        self.assertEqual([("draft_path", "patch")], [(e["code"], e["path"]) for e in p.items])

    def test_absolute_boomerang_symlink_path_is_rejected_by_draft_path(self):
        with tempfile.TemporaryDirectory() as outside_dir:
            outside = Path(outside_dir)
            hop = self.root / "hop"
            back = outside / "back"
            alias = outside / "ws-alias"
            parent_hop = self.root / "parent-hop"
            parent_alias = outside / "parent-alias"
            sub = self.root / "sub"
            sub.mkdir()
            sym_sub = self.root / "sym-sub"
            sub_alias = outside / "sub-alias"
            try:
                hop.symlink_to(outside, target_is_directory=True)
                back.symlink_to(self.root, target_is_directory=True)
                alias.symlink_to(self.root, target_is_directory=True)
                parent_hop.symlink_to(self.root.parent, target_is_directory=True)
                parent_alias.symlink_to(self.root.parent, target_is_directory=True)
                sym_sub.symlink_to(sub, target_is_directory=True)
                sub_alias.symlink_to(sub, target_is_directory=True)
            except OSError as exc:
                self.skipTest(f"symlink creation unavailable: {exc}")

            draft = self.write_draft(document(), "draft.json")
            self.write_json("patch.json", {"phases": {"id": "p", "label": "Boomerang"}})
            self.write_json("batch.json", [{"file": "train.py", "lines": "1"}])
            bad_prefixes = [
                self.root / "hop" / "back",
                self.root / "parent-hop" / self.root.name,
                self.root / "hop" / "back" / "sub" / "..",
                self.root / "sym-sub" / "..",
                sub_alias / "..",
            ]
            for prefix in bad_prefixes:
                with self.subTest(prefix=str(prefix)):
                    code, response = self.run_main("upsert", str(prefix / "draft.json"), "--workspace", str(self.root), "--patch", "patch.json")
                    self.assertEqual((1, [("draft_path", "draft")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

                    code, response = self.run_main("upsert", "draft.json", "--workspace", str(self.root), "--patch", str(prefix / "patch.json"))
                    self.assertEqual((1, [("draft_path", "patch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

                    code, response = self.run_main("excerpt", "--batch", str(prefix / "batch.json"), "--workspace", str(self.root))
                    self.assertEqual((1, [("draft_path", "batch")]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

            # Missing absolute paths outside the workspace report draft_path instead of leaking existence.
            missing_outside = outside / "missing.json"
            for args, err_path in (
                (("upsert", str(missing_outside), "--workspace", str(self.root), "--patch", "patch.json"), "draft"),
                (("upsert", "draft.json", "--workspace", str(self.root), "--patch", str(missing_outside)), "patch"),
                (("excerpt", "--batch", str(missing_outside), "--workspace", str(self.root)), "batch"),
            ):
                with self.subTest(missing_outside=err_path):
                    code, response = self.run_main(*args)
                    self.assertEqual((1, [("draft_path", err_path)]), (code, [(e["code"], e["path"]) for e in response["errors"]]))

            # Clean external aliases of the workspace root / parent and non-symlink sub/.. remain accepted.
            for good_batch in (
                alias / "batch.json",
                parent_alias / self.root.name / "batch.json",
                self.root / "sub" / ".." / "batch.json",
            ):
                with self.subTest(good_batch=str(good_batch)):
                    code, response = self.run_main("excerpt", "--batch", str(good_batch), "--workspace", str(self.root))
                    self.assertEqual(0, code, response)
            self.assertEqual("Train", json.loads(draft.read_text(encoding="utf-8"))["phases"][0]["label"])


if __name__ == "__main__": unittest.main()
