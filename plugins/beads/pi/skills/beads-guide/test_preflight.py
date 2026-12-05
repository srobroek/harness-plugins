#!/usr/bin/env python3
"""Focused regression tests for the Beads preflight helpers."""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

MODULE_PATH = Path(__file__).with_name("preflight.py")
SPEC = importlib.util.spec_from_file_location("beads_preflight", MODULE_PATH)
assert SPEC and SPEC.loader
preflight = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(preflight)


class BeadsPreflightRegressionTests(unittest.TestCase):
    def test_missing_bd_remedy_keeps_path_outside_single_quotes(self) -> None:
        with patch.object(preflight.shutil, "which", return_value=None):
            outcome = preflight.check_bd_available({})
        self.assertEqual(outcome["status"], "fail")
        remedy = outcome["fix"].replace("<directory-containing-bd>", "/opt/bd")
        expanded = subprocess.run(
            ["/bin/sh", "-c", remedy + '; printf %s "$PATH"'],
            env={"PATH": "/usr/bin"},
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        self.assertEqual(expanded, "/opt/bd:/usr/bin")

    def test_path_remedy_quotes_the_directory_and_expands_path(self) -> None:
        self.assertEqual(
            preflight.path_remedy("/opt/my tools/bin"),
            "export PATH='/opt/my tools/bin'\":$PATH\"",
        )
        self.assertEqual(preflight.path_remedy("/usr/local/bin"), 'export PATH=/usr/local/bin":$PATH"')

    def test_invalid_utf8_command_output_is_replaced(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            stub = Path(directory) / "bd"
            stub.write_text("#!/usr/bin/env python3\nimport os; os.write(1, b'\\xff\\xfe')", encoding="utf-8")
            stub.chmod(0o700)
            with patch.dict(os.environ, {"PATH": f"{directory}{os.pathsep}{os.environ.get('PATH', '')}"}):
                result = preflight.run_bd(["--version"], timeout_seconds=1)
        self.assertEqual(result.returncode, 0)
        self.assertIn("\ufffd", result.stdout)

    def test_missing_database_uses_bootstrap_when_origin_has_dolt_data(self) -> None:
        info = preflight.CommandResult(1, "", "no beads database found", command=("bd", "info", "--json"))
        origin = preflight.CommandResult(
            0,
            "abc123\trefs/dolt/data\n",
            "",
            command=("git", "ls-remote", "origin", "refs/dolt/data"),
        )
        with patch.object(preflight, "run_bd", return_value=info), patch.object(preflight, "run_git", return_value=origin):
            result = preflight.check_store_reachable({"timeout_seconds": 1})
        self.assertEqual(result["fix"], "bd bootstrap --yes")
        self.assertIn("references/setup.md", result["detail"])

    def test_missing_database_uses_init_when_origin_has_no_dolt_data(self) -> None:
        info = preflight.CommandResult(1, "", "no beads database found", command=("bd", "info", "--json"))
        origin = preflight.CommandResult(2, "", "fatal: No such remote 'origin'", command=("git", "ls-remote", "origin", "refs/dolt/data"))
        with patch.object(preflight, "run_bd", return_value=info), patch.object(preflight, "run_git", return_value=origin):
            result = preflight.check_store_reachable({"timeout_seconds": 1})
        self.assertEqual(result["fix"], "bd init --init-if-missing --skip-hooks --skip-agents")
        self.assertIn("confirm the git origin first", result["detail"])
        self.assertIn("references/setup.md", result["detail"])

    def test_missing_database_ready_failure_points_to_store_remedy(self) -> None:
        command = preflight.CommandResult(1, "", "no beads database found", command=("bd", "ready", "--json"))
        with patch.object(preflight, "run_bd", return_value=command):
            result = preflight.check_ready_work({"timeout_seconds": 1})
        self.assertNotEqual(result["fix"], "bd ready --json")
        self.assertIn("store-reachable", result["fix"])

    def test_no_remote_warns_with_add_remedy(self) -> None:
        command = preflight.CommandResult(0, "No remotes configured.\n", "")
        with patch.object(preflight, "run_bd", return_value=command):
            result = preflight.check_remote_sync({"timeout_seconds": 1})
        self.assertEqual(result["status"], "warn")
        self.assertEqual(result["fix"], "bd dolt remote add origin git+https://github.com/OWNER/REPO.git")
        self.assertIn("bd dolt push exits 0 without pushing", result["detail"])

    def test_git_ssh_remote_warns_with_https_rewrite(self) -> None:
        command = preflight.CommandResult(0, "origin git+ssh://git@github.com/OWNER/REPO.git\n", "")
        with patch.object(preflight, "run_bd", return_value=command):
            result = preflight.check_remote_sync({"timeout_seconds": 1})
        self.assertEqual(result["status"], "warn")
        self.assertIn("origin (git+ssh://git@github.com/OWNER/REPO.git) uses ssh", result["detail"])
        self.assertEqual(
            result["fix"], "bd dolt remote remove origin && bd dolt remote add origin git+https://github.com/OWNER/REPO.git"
        )

    def test_git_https_remote_passes(self) -> None:
        command = preflight.CommandResult(0, "origin git+https://github.com/OWNER/REPO.git\n", "")
        with patch.object(preflight, "run_bd", return_value=command):
            result = preflight.check_remote_sync({"timeout_seconds": 1})
        self.assertEqual(result["status"], "pass")

    def test_multiple_https_remotes_pass(self) -> None:
        command = preflight.CommandResult(
            0,
            "origin git+https://github.com/OWNER/REPO.git\nbackup git+https://example.test/ledger.git\n",
            "",
        )
        with patch.object(preflight, "run_bd", return_value=command):
            result = preflight.check_remote_sync({"timeout_seconds": 1})
        self.assertEqual(result["status"], "pass")

    def test_one_ssh_remote_among_several_warns_for_that_remote(self) -> None:
        command = preflight.CommandResult(
            0, "origin git+https://github.com/OWNER/REPO.git\nbackup git@example.test:team/ledger.git\n", ""
        )
        with patch.object(preflight, "run_bd", return_value=command):
            result = preflight.check_remote_sync({"timeout_seconds": 1})
        self.assertEqual(result["status"], "warn")
        self.assertEqual(
            result["fix"], "bd dolt remote remove backup && bd dolt remote add backup git+https://example.test/team/ledger.git"
        )

    def test_https_remote_rewrites(self) -> None:
        cases = {
            "git+ssh://git@github.com/OWNER/REPO.git": "git+https://github.com/OWNER/REPO.git",
            "git+ssh://example.test/ledger.git": "git+https://example.test/ledger.git",
            "git@example.test:team/ledger.git": "git+https://example.test/team/ledger.git",
            "ssh://git@[2001:db8::1]/team/ledger": "git+https://[2001:db8::1]/team/ledger",
            "git@[2001:db8::1]:team/ledger": "git+https://[2001:db8::1]/team/ledger",
            "ssh://git@example.test:2222/team/ledger": None,
            "ssh://git@[2001:db8::1]:2222/team/ledger": None,
            "git@example.test:team/a;b": None,
            "git+ssh://example.test/team/../x": None,
            "git+https://github.com/OWNER/REPO.git": None,
            "https://user@example.test/ledger.git": None,
            "file:///srv/ledger": None,
        }
        for url, expected in cases.items():
            with self.subTest(url=url):
                self.assertEqual(preflight.https_remote(url), expected)

    def test_ssh_detection_is_independent_of_conversion(self) -> None:
        cases = {
            "ssh://git@[2001:db8::1]:2222/team/ledger": True,
            "git@example.test:team/a;b": True,
            "git+ssh://x/y": True,
            "git+https://github.com/OWNER/REPO.git": False,
            "file:///srv/ledger": False,
        }
        for url, expected in cases.items():
            with self.subTest(url=url):
                self.assertEqual(preflight.is_ssh_remote(url), expected)

    def test_scp_remote_with_any_user_warns_with_rewrite(self) -> None:
        command = preflight.CommandResult(0, "origin alice@example.test:team/ledger.git\n", "")
        with patch.object(preflight, "run_bd", return_value=command):
            result = preflight.check_remote_sync({"timeout_seconds": 1})
        self.assertEqual(result["status"], "warn")
        self.assertEqual(
            result["fix"], "bd dolt remote remove origin && bd dolt remote add origin git+https://example.test/team/ledger.git"
        )

    def test_ambiguous_ssh_remote_warns_without_rewrite(self) -> None:
        command = preflight.CommandResult(0, "origin ssh://git@[2001:db8::1]:2222/team/ledger\n", "")
        with patch.object(preflight, "run_bd", return_value=command):
            result = preflight.check_remote_sync({"timeout_seconds": 1})
        self.assertEqual(result["status"], "warn")
        self.assertIsNone(result["fix"])
        self.assertIn("rewrite it by hand", result["detail"])

    def test_rewrite_quotes_every_argument(self) -> None:
        self.assertEqual(
            preflight.remote_rewrite([("origin", "git@h:o/r")]), "bd dolt remote remove origin && bd dolt remote add origin git+https://h/o/r"
        )
        self.assertEqual(
            preflight.remote_rewrite([("a~b", "git@h:o/r~x")]),
            "bd dolt remote remove 'a~b' && bd dolt remote add 'a~b' 'git+https://h/o/r~x'",
        )

    def test_garbage_remote_line_skips(self) -> None:
        command = preflight.CommandResult(0, "this is garbage\n", "")
        with patch.object(preflight, "run_bd", return_value=command):
            result = preflight.check_remote_sync({"timeout_seconds": 1})
        self.assertEqual(result["status"], "skip")

    def test_non_text_ready_output_fails_without_traceback(self) -> None:
        command = preflight.CommandResult(0, {"ready": True}, "", command=("bd", "ready", "--json"))  # type: ignore[arg-type]
        with patch.object(preflight, "run_bd", return_value=command):
            result = preflight.check_ready_work({"timeout_seconds": 1})
        self.assertEqual(result["status"], "fail")
        self.assertIn("unparseable JSON", result["detail"])

    def test_non_text_error_output_is_bounded(self) -> None:
        command = preflight.CommandResult(1, {"stdout": True}, ["stderr"], command=("bd", "ready", "--json"))  # type: ignore[arg-type]
        with patch.object(preflight, "run_bd", return_value=command):
            result = preflight.check_ready_work({"timeout_seconds": 1})
        self.assertEqual(result["status"], "fail")
        self.assertIn("command exited 1", result["detail"])

    def test_arbitrary_successful_remote_output_does_not_pass(self) -> None:
        command = preflight.CommandResult(0, "NOT A DOLT REMOTE LIST", "")
        with patch.object(preflight, "run_bd", return_value=command):
            result = preflight.check_remote_sync({"timeout_seconds": 1})
        self.assertNotEqual(result["status"], "pass")

    def test_successful_version_without_semantic_version_fails(self) -> None:
        command = preflight.CommandResult(0, "bd development build", "")
        with patch.object(preflight.shutil, "which", return_value="/usr/bin/bd"), patch.object(
            preflight, "run_bd", return_value=command
        ):
            result = preflight.check_bd_available({"timeout_seconds": 1})
        self.assertEqual(result["status"], "fail")
        self.assertIn("parseable semantic version", result["detail"])

    def test_default_bound_outlasts_a_cold_store_while_an_injected_bound_still_stops_it(self) -> None:
        # A cold embedded store answers after 30-50 s; this stub answers after 8 s, 3 s
        # past the old 5 s default, so a default that cannot wait out a slow open fails here.
        with tempfile.TemporaryDirectory() as directory:
            stub = Path(directory) / "bd"
            stub.write_text("#!/usr/bin/env python3\nimport time; time.sleep(8); print('[]')\n", encoding="utf-8")
            stub.chmod(0o700)
            with patch.dict(os.environ, {"PATH": f"{directory}{os.pathsep}{os.environ.get('PATH', '')}"}):
                cold = preflight.check_ready_work({})
                bounded = preflight.check_ready_work({"timeout_seconds": 1})
        self.assertEqual(cold["status"], "pass", cold["detail"])
        self.assertEqual(bounded["status"], "warn")
        self.assertIn("timed out after 1 seconds", bounded["detail"])


# The fixture shared/release-slices.test.ts reads too: plugins/beads/shared/fixtures/release-slices.json.
FIXTURE_PATH = Path(__file__).resolve().parents[3] / "shared" / "fixtures" / "release-slices.json"


def ledger_answers(config: dict[str, str], rows: list) -> object:
    """A run_bd stand-in answering config keys from config and the full list from rows."""

    def answer(args: list[str], _timeout: float = 60) -> object:
        command = ("bd", *args)
        if args[:2] == ["config", "get"]:
            body = json.dumps({"key": args[2], "value": config.get(args[2], "")})
            return preflight.CommandResult(0, body, "", command=command)
        if args == ["list", "--all", "--json", "--limit", "0"]:
            return preflight.CommandResult(0, json.dumps(rows), "", command=command)
        return preflight.CommandResult(1, "", "unexpected", command=command)

    return answer


@unittest.skipUnless(FIXTURE_PATH.is_file(), "the shared release-slices fixture ships only in the source tree")
class ReleaseSlicesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cases = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))["cases"]
        self.fixture = self.cases[0]

    def test_fixture_findings_match_the_typescript_analysis(self) -> None:
        for case in self.cases:
            with self.subTest(case=case["name"]):
                snapshot = preflight.snapshot_from(case["list"], case["config"]["release.current"])
                self.assertIsInstance(snapshot, dict)
                pairs = [[item["beadId"], item["rule"]] for item in preflight.analyze_slices(snapshot)]
                self.assertEqual(pairs, case["expected"])

    def test_the_fixture_covers_rc01_a_closed_later_child_and_a_gate_posing_as_a_cut(self) -> None:
        findings = preflight.analyze_slices(preflight.snapshot_from(self.fixture["list"], "1.0.0"))
        messages = {(item["beadId"], item["message"]) for item in findings}
        self.assertIn(("t-rc01", "malformed slice label rc.01"), messages)
        self.assertIn(("t-g1", "invalid cut bead: a cut bead is a task, not gate"), messages)
        self.assertIn(["t-e1.3", "epic-order"], [[item["beadId"], item["rule"]] for item in findings])
        self.assertFalse([item for item in findings if item["message"].startswith("more than one cut bead")])

    def test_label_grammar_matches_the_typescript_grammar(self) -> None:
        self.assertEqual(preflight.label_problem("rc.01"), "malformed slice label rc.01")
        self.assertEqual(preflight.label_problem("rc.0"), "malformed slice label rc.0")
        self.assertIsNone(preflight.label_problem("rc.10"))
        self.assertTrue(preflight.is_release_label("rc.01"))
        self.assertEqual(preflight.label_problem("rc.foo"), "malformed slice label rc.foo")
        self.assertEqual(preflight.label_problem("rc.10000"), "malformed slice label rc.10000")
        self.assertEqual(preflight.slice_number("rc.9999"), 9999)
        self.assertIsNone(preflight.slice_number("rc.9007199254740993"))
        self.assertEqual(preflight.label_problem("release:1234567.0.0"), "malformed release label release:1234567.0.0")
        self.assertEqual(preflight.release_version("release:999999.0.0"), "999999.0.0")

    def test_config_reads_tell_unset_from_an_invalid_shape(self) -> None:
        self.assertEqual(preflight.read_config({"key": "release.model", "value": ""}), ("unset", None))
        self.assertEqual(preflight.read_config({}), ("invalid", None))
        empty = preflight.CommandResult(0, "{}", "", command=("bd", "config"))
        with patch.object(preflight, "run_bd", return_value=empty):
            outcome = preflight.check_release_slices({})
        self.assertEqual(outcome["status"], "warn")
        self.assertIn("unrecognized JSON shape", outcome["detail"])
        answered = {"info_command": preflight.CommandResult(0, "{}", "")}

        def model_rc_current_empty(args: list[str], _timeout: float = 60) -> object:
            return preflight.CommandResult(0, '{"value":"rc"}', "") if args[2] == "release.model" else empty

        with patch.object(preflight, "run_bd", side_effect=model_rc_current_empty):
            current = preflight.check_release_slices(answered)
        self.assertEqual(
            current,
            {
                "status": "fail",
                "detail": "bd config get release.current --json returned an unrecognized JSON shape, without a string value",
                "fix": "bd config get release.current --json",
            },
        )

    def test_feature_and_molecule_both_root_a_feature(self) -> None:
        for kind in ("feature", "molecule"):
            rows = [
                {"id": "f", "issue_type": kind, "status": "open", "labels": []},
                {"id": "s", "issue_type": "task", "status": "open", "labels": ["rc.1", "release:1.0.0"], "parent": "f"},
                {"id": "s.1", "issue_type": "task", "status": "open", "labels": [], "parent": "s"},
            ]
            pairs = [[item["beadId"], item["rule"]] for item in preflight.analyze_slices(preflight.snapshot_from(rows, "1.0.0"))]
            self.assertIn(["f", "slice"], pairs)
            self.assertIn(["s", "feature-step"], pairs)
            self.assertFalse([pair for pair in pairs if pair[0] == "s.1"])

    def test_skips_a_ledger_without_release_slices(self) -> None:
        with patch.object(preflight, "run_bd", side_effect=ledger_answers({}, [])):
            outcome = preflight.check_release_slices({})
        self.assertEqual(outcome["status"], "skip")
        self.assertEqual(outcome["detail"], "release.model is unset; this ledger does not use release slices")

    def test_fails_with_the_count_and_the_first_findings(self) -> None:
        with patch.object(preflight, "run_bd", side_effect=ledger_answers(self.fixture["config"], self.fixture["list"])):
            outcome = preflight.check_release_slices({})
        self.assertEqual(outcome["status"], "fail")
        self.assertTrue(
            outcome["detail"].startswith(f"{len(self.fixture['expected'])} release-slice finding(s); first: t-e1.2 [epic-order] ")
        )
        self.assertIn("beads_slice move t-e1.2", outcome["fix"])

    def test_passes_a_clean_ledger(self) -> None:
        config = {"release.model": "rc", "release.current": "1.0.0"}
        final_cut = {"id": "t-cf", "issue_type": "task", "status": "open", "labels": ["release:1.0.0"], "metadata": {"release_cut": "final"}}
        with patch.object(preflight, "run_bd", side_effect=ledger_answers(config, [final_cut])):
            outcome = preflight.check_release_slices({})
        self.assertEqual(outcome, {"status": "pass", "detail": "no release-slice findings among 1 beads", "fix": None})
        with patch.object(preflight, "run_bd", side_effect=ledger_answers(config, [])):
            empty = preflight.check_release_slices({})
        self.assertTrue(empty["detail"].startswith("1 release-slice finding(s); first: cut:final [cut] "))

    def test_a_failed_config_read_is_warn_or_fail_never_skip(self) -> None:
        failing = preflight.CommandResult(1, "", "config table is locked", command=("bd", "config"))
        with patch.object(preflight, "run_bd", return_value=failing):
            unknown = preflight.check_release_slices({})
            answered = preflight.check_release_slices({"info_command": preflight.CommandResult(0, "{}", "")})
        self.assertEqual(
            unknown,
            {
                "status": "warn",
                "detail": "bd config get release.model --json failed: config table is locked",
                "fix": "bd config get release.model --json",
            },
        )
        self.assertEqual(answered["status"], "fail")
        garbled = preflight.CommandResult(0, "not json", "")
        with patch.object(preflight, "run_bd", return_value=garbled):
            outcome = preflight.check_release_slices({"info_command": preflight.CommandResult(0, "{}", "")})
        self.assertEqual(outcome["detail"], "bd config get release.model --json returned unparseable JSON")

    def test_reads_enveloped_config(self) -> None:
        self.assertEqual(preflight.config_value({"schema_version": 1, "data": {"value": "rc"}}), "rc")
        self.assertIsNone(preflight.config_value({"value": ""}))


if __name__ == "__main__":
    unittest.main()
