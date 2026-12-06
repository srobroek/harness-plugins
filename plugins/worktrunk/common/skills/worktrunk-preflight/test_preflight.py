#!/usr/bin/env python3
"""Focused regression tests for the Worktrunk preflight helpers."""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import tomllib
import unittest
from unittest.mock import patch


MODULE_PATH = Path(__file__).with_name("preflight.py")
SPEC = importlib.util.spec_from_file_location("worktrunk_preflight", MODULE_PATH)
assert SPEC and SPEC.loader
preflight = importlib.util.module_from_spec(SPEC)
sys.modules["worktrunk_preflight"] = preflight
SPEC.loader.exec_module(preflight)


class FakeContext:
    def __init__(
        self,
        root: Path,
        remote: str | None = None,
        ignored: tuple[str, ...] = ("node_modules",),
        hook_config: str = "",
    ) -> None:
        self.cwd = root
        self.git_root = root
        self.git_root_error = None
        self.ignored_config_keys: list[str] = []
        self.remote = remote
        self.ignored = set(ignored)
        self.hook_config = hook_config

    def require_git_root(self) -> Path:
        return self.git_root

    def run(self, *args: str, **kwargs: object) -> preflight.CommandResult:
        if args[:3] == ("git", "check-ignore", "-q"):
            return preflight.CommandResult(0 if args[3] in self.ignored else 1)
        if args == ("git", "config", "--get", "remote.origin.url"):
            return preflight.CommandResult(0, f"{self.remote or ''}\n")
        if args == ("wt", "config", "show"):
            return preflight.CommandResult(0, self.hook_config)
        raise AssertionError(f"unexpected command: {args}")


class PreflightRegressionTests(unittest.TestCase):
    def test_invalid_utf8_command_output_is_reported_without_traceback(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / "emit-invalid-utf8.py"
            script.write_text("#!/usr/bin/env python3\nimport os; os.write(1, b'\\xff\\xfe')", encoding="utf-8")
            script.chmod(0o700)
            result = preflight.Context().run(str(script))
        self.assertEqual(result.returncode, 0)
        self.assertIn("\ufffd", result.stdout)

    def test_empty_or_unrelated_include_warns_and_matching_include_passes(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            include = root / ".worktreeinclude"
            context = FakeContext(root)

            include.write_text("# only unrelated state\n.cache/\n", encoding="utf-8")
            self.assertEqual(preflight.check_provisioning_include(context).status, "warn")

            include.write_text("node_modules/\n", encoding="utf-8")
            result = preflight.check_provisioning_include(context)
            self.assertEqual(result.status, "pass")
            self.assertIn("node_modules", result.detail)

    def test_declared_dependency_missing_from_partial_copy_warns_with_repair(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "package.json").write_text(
                json.dumps({"dependencies": {"present": "1.0.0", "missing": "1.0.0"}}),
                encoding="utf-8",
            )
            (root / "node_modules" / "present").mkdir(parents=True)
            result = preflight.check_node_modules_integrity(FakeContext(root))
            self.assertEqual(result.status, "warn")
            self.assertIn("missing", result.detail)
            self.assertIn("bun install --frozen-lockfile", result.fix)

    def test_platform_optional_dependency_can_be_absent(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "package.json").write_text(
                json.dumps(
                    {
                        "dependencies": {"present": "1.0.0"},
                        "optionalDependencies": {"platform-only": "1.0.0"},
                    }
                ),
                encoding="utf-8",
            )
            (root / "node_modules" / "present").mkdir(parents=True)
            result = preflight.check_node_modules_integrity(FakeContext(root))
            self.assertEqual(result.status, "pass")
            self.assertIn("declared node_modules packages", result.detail)

    def test_skeleton_bun_types_warns_with_repair(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "node_modules" / "@types" / "bun").mkdir(parents=True)
            result = preflight.check_node_modules_integrity(FakeContext(root))
            self.assertEqual(result.status, "warn")
            self.assertIn("TS2688", result.detail)
            self.assertIn("bun install --frozen-lockfile", result.fix)

    def test_invalid_git_metadata_is_a_failure(self) -> None:
        class BrokenContext(FakeContext):
            def run(self, *args: str, **kwargs: object) -> preflight.CommandResult:
                return preflight.CommandResult(128, stderr="not a git repository")

        result = preflight.check_cwd_is_worktree(BrokenContext(Path.cwd()))
        self.assertEqual(result.status, "fail")
        self.assertIn("not a git repository", result.detail)

    def test_hook_approvals_checks_declared_executable_paths(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            hook = root / "verify.sh"
            hook.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")

            class ApprovalContext(FakeContext):
                def __init__(self, payload: dict[str, object]) -> None:
                    super().__init__(root)
                    self.payload = payload

                def run(self, *args: str, **kwargs: object) -> preflight.CommandResult:
                    if args == ("wt", "config", "approvals", "list", "--format=json"):
                        return preflight.CommandResult(0, json.dumps(self.payload))
                    return super().run(*args, **kwargs)

            payload = {
                "state": "approved",
                "commands": [{"phase": "pre-merge", "name": "verify", "template": "./verify.sh", "approved": True}],
                "stale": [],
            }
            self.assertEqual(preflight.check_hook_approvals(ApprovalContext(payload)).status, "fail")
            hook.chmod(0o755)
            result = preflight.check_hook_approvals(ApprovalContext(payload))
            self.assertEqual(result.status, "pass")
            self.assertIn("present, executable, and approved", result.detail)

    def test_interpreter_hook_only_requires_script_readability(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "verify.py"
            script.write_text("print('ok')\n", encoding="utf-8")

            class ApprovalContext(FakeContext):
                def run(self, *args: str, **kwargs: object) -> preflight.CommandResult:
                    if args == ("wt", "config", "approvals", "list", "--format=json"):
                        return preflight.CommandResult(
                            0,
                            json.dumps({"state": "approved", "commands": [{"phase": "pre-start", "name": "verify", "template": "python3 ./verify.py", "approved": True}]}),
                        )
                    return super().run(*args, **kwargs)

            result = preflight.check_hook_approvals(ApprovalContext(root))
            self.assertEqual(result.status, "pass")

    def test_hook_approvals_reports_missing_declared_executable(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            class ApprovalContext(FakeContext):
                def run(self, *args: str, **kwargs: object) -> preflight.CommandResult:
                    if args == ("wt", "config", "approvals", "list", "--format=json"):
                        return preflight.CommandResult(
                            0,
                            json.dumps({"state": "approved", "commands": [{"phase": "pre-start", "name": "verify", "template": "./missing.sh", "approved": True}]}),
                        )
                    return super().run(*args, **kwargs)

            result = preflight.check_hook_approvals(ApprovalContext(root))
            self.assertEqual(result.status, "fail")
            self.assertIn("missing hook executables", result.detail)

    def test_hook_approvals_reports_missing_pathless_executable(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            class ApprovalContext(FakeContext):
                def run(self, *args: str, **kwargs: object) -> preflight.CommandResult:
                    if args == ("wt", "config", "approvals", "list", "--format=json"):
                        return preflight.CommandResult(
                            0,
                            json.dumps({"state": "approved", "commands": [{"phase": "pre-start", "name": "verify", "template": "missing-tool verify", "approved": True}]}),
                        )
                    return super().run(*args, **kwargs)

            result = preflight.check_hook_approvals(ApprovalContext(root))
            self.assertEqual(result.status, "fail")
            self.assertIn("missing-tool", result.detail)

    def test_invalid_package_manifest_warns_with_repair(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "package.json").write_text("{not-json", encoding="utf-8")
            (root / "node_modules").mkdir()
            result = preflight.check_node_modules_integrity(FakeContext(root))
            self.assertEqual(result.status, "warn")
            self.assertIn("package.json is unreadable or invalid", result.detail)
            self.assertIn("bun install --frozen-lockfile", result.fix)

    def test_only_warn_exits_nonzero(self) -> None:
        original_checks = preflight.CHECKS
        preflight.CHECKS = [("selected", lambda _ctx: preflight.Result("warn", "needs attention"))]
        output = io.StringIO()
        try:
            with contextlib.redirect_stdout(output):
                exit_code = preflight.main(["--only", "selected", "--json"])
        finally:
            preflight.CHECKS = original_checks
        report = json.loads(output.getvalue())
        self.assertEqual(exit_code, 1)
        self.assertFalse(report["ok"])
    def test_non_text_command_output_fails_closed(self) -> None:
        class MalformedContext(FakeContext):
            def run(self, *args: str, **kwargs: object) -> preflight.CommandResult:
                if args == ("wt", "--version"):
                    return preflight.CommandResult(0, {"version": "1.0"}, ["not", "text"])  # type: ignore[arg-type]
                return super().run(*args, **kwargs)

        result = preflight.check_wt_available(MalformedContext(Path.cwd()))
        self.assertEqual(result.status, "fail")
        self.assertIn("non-text", result.detail)

    def test_malformed_approval_output_fails_default_report(self) -> None:
        class MalformedContext(FakeContext):
            def run(self, *args: str, **kwargs: object) -> preflight.CommandResult:
                if args == ("wt", "config", "approvals", "list", "--format=json"):
                    return preflight.CommandResult(0, {"commands": []}, "")  # type: ignore[arg-type]
                return super().run(*args, **kwargs)

        context = MalformedContext(Path.cwd())
        result = preflight.check_hook_approvals(context)
        self.assertEqual(result.status, "fail")

        original_checks = preflight.CHECKS
        preflight.CHECKS = [("hook-approvals", preflight.check_hook_approvals)]
        output = io.StringIO()
        try:
            with patch.object(preflight, "Context", return_value=context), contextlib.redirect_stdout(output):
                exit_code = preflight.main(["--json"])
        finally:
            preflight.CHECKS = original_checks
        report = json.loads(output.getvalue())
        self.assertEqual(exit_code, 1)
        self.assertFalse(report["ok"])

    def test_provisioning_hook_passes_for_user_post_start_copy(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            home = root / "home"
            config = home / ".config" / "worktrunk" / "config.toml"
            config.parent.mkdir(parents=True)
            config.write_text("[post-start]\ncopy = \"wt step copy-ignored --require-include\"\n", encoding="utf-8")
            context = FakeContext(root)
            with patch.object(Path, "home", return_value=home):
                result = preflight.check_provisioning_hook(context)
            self.assertEqual(result.status, "pass")
            self.assertIn("post-start", result.detail)

    def test_provisioning_hook_fails_when_copy_hook_is_absent(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            home = root / "home"
            context = FakeContext(root)
            with patch.object(Path, "home", return_value=home):
                result = preflight.check_provisioning_hook(context)
            self.assertEqual(result.status, "fail")
            self.assertIn("[post-start]", result.detail)
            self.assertIn("copy-ignored", result.detail)

    def test_provisioning_copy_hook_is_bounded_and_still_recognised(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            home = root / "home"
            with patch.object(Path, "home", return_value=home):
                absent = preflight.check_provisioning_hook(FakeContext(root))
            self.assertIn("setpgrp", absent.detail)
            config = home / ".config" / "worktrunk" / "config.toml"
            config.parent.mkdir(parents=True)
            config.write_text(
                f"[post-start]\ncopy-ignored = {json.dumps(preflight.PROVISIONING_COPY_COMMAND)}\n", encoding="utf-8"
            )
            with patch.object(Path, "home", return_value=home):
                result = preflight.check_provisioning_hook(FakeContext(root))
            self.assertEqual(result.status, "pass")

    def _run_copy_hook(self, seconds: int, path: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["/bin/sh", "-c", preflight.provisioning_copy_command(seconds)],
            env={"PATH": path},
            capture_output=True,
            text=True,
            check=False,
        )

    def _fake_wt(self, directory: str, script: str) -> str:
        wt = Path(directory) / "wt"
        wt.write_text(f"#!/bin/sh\n{script}\n", encoding="utf-8")
        wt.chmod(0o755)
        return directory

    def test_copy_hook_wrapper_passes_exit_code_through(self) -> None:
        perl_dir = str(Path(shutil.which("perl") or "/usr/bin/perl").parent)
        with tempfile.TemporaryDirectory() as directory:
            done = self._run_copy_hook(5, f"{self._fake_wt(directory, 'exit 3')}:{perl_dir}")
        self.assertEqual(done.returncode, 3)

    def test_copy_hook_wrapper_kills_the_process_group_on_timeout(self) -> None:
        perl_dir = str(Path(shutil.which("perl") or "/usr/bin/perl").parent)
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / "child.pid"
            bin_dir = self._fake_wt(directory, f"sleep 30 &\necho $! > {marker}\nwait")
            done = self._run_copy_hook(1, f"{bin_dir}:{perl_dir}:/bin")
            self.assertEqual(done.returncode, 124)
            self.assertIn("timed out after 1s", done.stderr)
            pid = int(marker.read_text(encoding="utf-8").strip())
            time.sleep(0.3)
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)

    def test_copy_hook_wrapper_errors_when_wt_cannot_run(self) -> None:
        perl_dir = str(Path(shutil.which("perl") or "/usr/bin/perl").parent)
        done = self._run_copy_hook(5, perl_dir)
        self.assertEqual(done.returncode, 127)
        self.assertIn("cannot run wt", done.stderr)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "pyproject.toml").write_text("[project]\nname = \"example\"\n", encoding="utf-8")
            (root / "uv.lock").write_text("version = 1\n", encoding="utf-8")
            home = root / "home"
            context = FakeContext(root, ignored=())
            with patch.object(Path, "home", return_value=home):
                result = preflight.check_provisioning_hook(context)
            self.assertEqual(result.status, "fail")
            self.assertIn('deps = "uv sync"', result.detail)

    def test_hook_runs_skips_env_prefix(self) -> None:
        self.assertTrue(preflight.hook_runs("env UV_PROJECT_ENVIRONMENT=.venv-custom uv sync", "uv", ("sync",)))
        self.assertTrue(preflight.hook_runs("FOO=1 uv sync", "uv", ("sync",)))
        # Lenient by design (as on main): a printed uv sync also counts.
        self.assertTrue(preflight.hook_runs("echo uv sync", "uv", ("sync",)))
        self.assertTrue(preflight.hook_runs("env -u VIRTUAL_ENV UV_PROJECT_ENVIRONMENT=.venv-custom uv sync --locked", "uv", ("sync",)))
        self.assertTrue(preflight.hook_runs("env -i --unset=X -C /tmp uv sync", "uv", ("sync",)))
        self.assertTrue(preflight.hook_runs("UV_PROJECT_ENVIRONMENT=.venv-custom command uv sync --locked", "uv", ("sync",)))
        self.assertTrue(preflight.hook_runs("mise exec -- uv sync", "uv", ("sync",)))

    def test_hook_runs_shared_forms(self) -> None:
        forms = json.loads(Path(__file__).with_name("hook-forms.json").read_text(encoding="utf-8"))
        self.assertGreater(len(forms), 15)
        for form in forms:
            with self.subTest(command=form["command"]):
                self.assertIs(
                    preflight.hook_runs(form["command"], form["executable"], tuple(form["words"])), form["expected"]
                )

    def test_parity_cases_include_covers(self) -> None:
        cases = json.loads(Path(__file__).with_name("parity-cases.json").read_text(encoding="utf-8"))
        for case in cases["includeCovers"]:
            with self.subTest(pattern=case["pattern"]):
                self.assertIs(preflight.include_covers_dependency(case["pattern"], case["dependency"]), case["expected"])

    def test_parity_cases_apply_scans_only_lf_boundaries(self) -> None:
        cases = json.loads(Path(__file__).with_name("parity-cases.json").read_text(encoding="utf-8"))
        for original in cases["applyOriginals"]:
            with self.subTest(original=original):
                status, text = self._apply(original, pyproject=True)
                self.assertEqual(status, "pass")
                parsed = tomllib.loads(text)
                self.assertIn("deps", parsed["post-start"])

    def test_apply_leaves_env_prefixed_uv_sync_hook_unchanged(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "pyproject.toml").write_text("[project]\nname = \"example\"\n", encoding="utf-8")
            (root / "uv.lock").write_text("version = 1\n", encoding="utf-8")
            home = root / "home"
            config = root / ".config" / "wt.toml"
            config.parent.mkdir(parents=True)
            original = '[post-start]\ndeps = "env -u VIRTUAL_ENV UV_PROJECT_ENVIRONMENT=.venv-custom uv sync --locked"\n'
            config.write_text(original, encoding="utf-8")
            context = FakeContext(root, ignored=())
            output = io.StringIO()
            with patch.object(preflight, "Context", return_value=context), patch.object(Path, "home", return_value=home), contextlib.redirect_stdout(output):
                preflight.main(["--only", "provisioning-hook", "--apply", "--json"])
            self.assertEqual(json.loads(output.getvalue())["checks"][0]["status"], "pass")
            self.assertEqual(config.read_text(encoding="utf-8"), original)

    def test_provisioning_hook_accepts_pre_start_with_blocking_note(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            home = root / "home"
            config = home / ".config" / "worktrunk" / "config.toml"
            config.parent.mkdir(parents=True)
            config.write_text("[[pre-start]]\ncopy = \"wt step copy-ignored\"\n", encoding="utf-8")
            context = FakeContext(root)
            with patch.object(Path, "home", return_value=home):
                result = preflight.check_provisioning_hook(context)
            self.assertEqual(result.status, "pass")
            self.assertIn("pre-start", result.detail)
            self.assertIn("block worktree creation", result.detail)

    def test_provisioning_hook_fix_appends_missing_entries_and_preserves_content(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            home = root / "home"
            config = root / ".config" / "wt.toml"
            original = '# keep this comment\n[step.copy-ignored]\nexclude = ["target/"]\n'
            config.parent.mkdir(parents=True)
            config.write_text(original, encoding="utf-8")
            context = FakeContext(root)
            output = io.StringIO()
            with patch.object(preflight, "Context", return_value=context), patch.object(Path, "home", return_value=home), contextlib.redirect_stdout(output):
                exit_code = preflight.main(["--only", "provisioning-hook", "--apply", "--json"])
            report = json.loads(output.getvalue())
            result = report["checks"][0]
            self.assertEqual(exit_code, 0)
            self.assertEqual(result["status"], "pass")
            self.assertEqual(
                config.read_text(encoding="utf-8"),
                original + f"\n[post-start]\ncopy-ignored = {json.dumps(preflight.PROVISIONING_COPY_COMMAND)}\n",
            )
            self.assertIn("wt config approvals add", result["detail"])

    def test_provisioning_hook_is_read_only_without_fix(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            home = root / "home"
            config = root / ".config" / "wt.toml"
            config.parent.mkdir(parents=True)
            config.write_text("# untouched\n", encoding="utf-8")
            context = FakeContext(root)
            before = config.read_bytes()
            with patch.object(Path, "home", return_value=home):
                result = preflight.check_provisioning_hook(context)
            self.assertEqual(result.status, "fail")
            self.assertEqual(config.read_bytes(), before)

    def test_matching_project_merge_settings_pass(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            config = home / ".config" / "worktrunk" / "config.toml"
            config.parent.mkdir(parents=True)
            config.write_text(
                '[projects."github.com/user/repo"]\nmerge.squash = false\nmerge.ff = false\n',
                encoding="utf-8",
            )
            context = FakeContext(Path(directory), "git@github.com:user/repo.git")
            with patch.object(Path, "home", return_value=home):
                result = preflight.check_merge_evidence(context)
            self.assertEqual(result.status, "pass")
            self.assertIn("github.com/user/repo", result.detail)

    def test_nonmatching_project_merge_settings_warn(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            config = home / ".config" / "worktrunk" / "config.toml"
            config.parent.mkdir(parents=True)
            config.write_text(
                '[projects."github.com/other/repo"]\nmerge.squash = false\nmerge.ff = false\n',
                encoding="utf-8",
            )
            context = FakeContext(Path(directory), "git@github.com:user/repo.git")
            with patch.object(Path, "home", return_value=home):
                result = preflight.check_merge_evidence(context)
            self.assertEqual(result.status, "warn")

    def test_audit_hook_runs_counts_provisioning(self) -> None:
        self.assertTrue(preflight.hook_runs("cat <<'EOF'\n# Don't edit\nThis file's generated.\nEOF\nuv sync", "uv", ("sync",)))
        # Lenient by design (as on main): a printed uv sync also counts.
        self.assertTrue(preflight.hook_runs("echo uv sync", "uv", ("sync",)))
        self.assertTrue(preflight.hook_runs("FOO=1 uv sync --frozen", "uv", ("sync",)))
        self.assertTrue(preflight.hook_runs("make deps && uv sync", "uv", ("sync",)))
        self.assertTrue(preflight.hook_runs(preflight.PROVISIONING_COPY_COMMAND, "wt", ("step", "copy-ignored")))

    def test_hook_runs_multiline_and_set_e(self) -> None:
        self.assertTrue(preflight.hook_runs("set -e\nuv sync", "uv", ("sync",)))
        self.assertTrue(preflight.hook_runs("set -e; uv sync", "uv", ("sync",)))
        self.assertFalse(preflight.hook_runs('echo "a\nuv sync"', "uv", ("sync",)))

    def test_hook_runs_comment_before_newline(self) -> None:
        self.assertTrue(preflight.hook_runs("set -e # stop on failure\nuv sync", "uv", ("sync",)))
        # Lenient by design (as on main): a commented uv sync also counts.
        self.assertTrue(preflight.hook_runs("echo hi # uv sync", "uv", ("sync",)))

    def test_apply_ignores_triple_quote_in_toml_comment(self) -> None:
        original = '[post-start]\nlint = "make lint" # was """\n\n[other]\nx = 1\n'
        status, text = self._apply(original, pyproject=True)
        self.assertEqual(status, "pass")
        parsed = tomllib.loads(text)
        self.assertIn("deps", parsed["post-start"])
        self.assertNotIn("deps", parsed["other"])

    def test_apply_refuses_when_keys_land_outside_post_start(self) -> None:
        original = '[post-start]\nlint = "make lint"\n\n[other]\nx = 1\n'
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "wt.toml"
            path.write_text(original, encoding="utf-8")
            with (
                patch.object(preflight, "_next_section_offset", return_value=None),
                self.assertRaises(OSError),
            ):
                preflight.append_provisioning_hook_block(path, '[post-start]\ndeps = "x"\n')
            self.assertEqual(path.read_text(encoding="utf-8"), original)

    def _apply(self, original: str, pyproject: bool = False) -> tuple[str, str]:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = root / ".config" / "wt.toml"
            config.parent.mkdir(parents=True)
            config.write_text(original, encoding="utf-8")
            if pyproject:
                (root / "pyproject.toml").write_text("[tool.uv]\n", encoding="utf-8")
            with patch.object(Path, "home", return_value=root / "home"):
                result = preflight.fix_provisioning_hook(FakeContext(root))
            return result.status, config.read_text(encoding="utf-8")

    def test_audit_apply_merges_into_header_with_comment(self) -> None:
        status, text = self._apply('[post-start] # my hooks\nlint = "make lint"\n')
        self.assertEqual(status, "pass")
        self.assertEqual(text.count("[post-start]"), 1)
        tomllib.loads(text)

    def test_apply_ignores_section_line_in_multiline_string(self) -> None:
        original = '[post-start]\nlint = """\n[example] # sample output\nmake lint\n"""\n\n[other]\nx = 1\n'
        status, text = self._apply(original, pyproject=True)
        self.assertEqual(status, "pass")
        table = tomllib.loads(text)["post-start"]
        self.assertEqual(table["lint"], "[example] # sample output\nmake lint\n")
        self.assertIn("uv sync", table.values())

    def test_audit_apply_picks_unused_key(self) -> None:
        status, text = self._apply('[post-start]\ndeps = "make deps"\n', pyproject=True)
        self.assertEqual(status, "pass")
        table = tomllib.loads(text)["post-start"]
        self.assertEqual(table["deps"], "make deps")
        self.assertIn("uv sync", table.values())

    def test_audit_apply_leaves_invalid_result_unchanged(self) -> None:
        original = "[post-start\nbroken = \n"
        status, text = self._apply(original)
        self.assertEqual(status, "fail")
        self.assertEqual(text, original)


if __name__ == "__main__":
    unittest.main()
