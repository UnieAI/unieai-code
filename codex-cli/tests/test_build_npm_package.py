"""Check the contents of npm archives staged from canonical release packages."""

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "codex-cli" / "scripts"))

import build_npm_package
from build_npm_package import CODEX_PLATFORM_PACKAGES


class NpmPackageTest(unittest.TestCase):
    def test_npm_archives_preserve_cli_runtime_without_standalone_executor(
        self,
    ) -> None:
        # Use an installed executable as prebuilt input: packaging must preserve its
        # bytes even when staging a package for another operating system.
        executable = shutil.which("whoami") or sys.executable
        for package, platform in CODEX_PLATFORM_PACKAGES.items():
            with self.subTest(package=package), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                target = platform["target_triple"]
                source = root / "vendor" / target
                suffix = ".exe" if platform["os"] == "win32" else ""
                metadata = {
                    "layoutVersion": 1,
                    "variant": "codex",
                    "version": "1.2.3",
                    "target": target,
                    "entrypoint": f"bin/codex{suffix}",
                    "execServer": f"bin/codex-exec-server{suffix}",
                    "resourcesDir": "codex-resources",
                    "pathDir": "codex-path",
                }
                files = [
                    metadata["entrypoint"],
                    metadata["execServer"],
                    f"bin/codex-code-mode-host{suffix}",
                    f"codex-path/rg{suffix}",
                ]
                if platform["os"] == "linux":
                    files.append("codex-resources/bwrap")
                elif platform["os"] == "win32":
                    files.extend(
                        [
                            "codex-resources/codex-command-runner.exe",
                            "codex-resources/codex-windows-sandbox-setup.exe",
                        ]
                    )
                for name in files:
                    destination = source / name
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(executable, destination)
                (source / "codex-package.json").write_text(json.dumps(metadata))
                original = {
                    path.relative_to(source).as_posix(): path.read_bytes()
                    for path in source.rglob("*")
                    if path.is_file()
                }
                archive_path = root / "package.tgz"
                subprocess.run(
                    [
                        sys.executable,
                        str(
                            REPO_ROOT / "codex-cli" / "scripts" / "build_npm_package.py"
                        ),
                        "--package",
                        package,
                        "--version",
                        "1.2.3",
                        "--vendor-src",
                        str(source.parent),
                        "--staging-dir",
                        str(root / "staged"),
                        "--pack-output",
                        str(archive_path),
                    ],
                    check=True,
                    capture_output=True,
                )
                with tarfile.open(archive_path, "r:gz") as archive:
                    prefix = f"package/vendor/{target}/"
                    actual = {
                        member.name.removeprefix(prefix): archive.extractfile(
                            member
                        ).read()
                        for member in archive.getmembers()
                        if member.isfile() and member.name.startswith(prefix)
                    }
                expected = original.copy()
                metadata = json.loads(expected.pop("codex-package.json"))
                expected.pop(metadata.pop("execServer"))
                self.assertEqual(json.loads(actual.pop("codex-package.json")), metadata)
                self.assertEqual(actual, expected)
                self.assertEqual(
                    {
                        path.relative_to(source).as_posix(): path.read_bytes()
                        for path in source.rglob("*")
                        if path.is_file()
                    },
                    original,
                )


    def test_pinned_lock_dependencies_pins_every_hoisted_package(self) -> None:
        # Global npm installs ignore npm-shrinkwrap.json: every hoisted lockfile
        # package, third-party ones included, is listed at its exact version.
        packages = {
            "": {"name": "agent-runtime"},
            "node_modules/@unieai/rabi": {"version": "0.2.2-rc.5"},
            "node_modules/@unieai/rabi-base": {"version": "0.2.2-rc.5"},
            "node_modules/zod": {"version": "4.6.7"},
            "node_modules/@unieai/rabi-agent/node_modules/zod": {"version": "4.6.6"},
            "node_modules/string-width-cjs": {"name": "string-width", "version": "4.2.3"},
            "node_modules/@unieai/node-addon-system-linux-x64": {"version": "1.0.0", "os": ["linux"], "optional": True},
            "node_modules/typescript": {"version": "5.9.0", "dev": True},
        }
        original = build_npm_package.AGENT_RUNTIME_ROOT
        with tempfile.TemporaryDirectory() as temp:
            (Path(temp) / "package-lock.json").write_text(json.dumps({"packages": packages}))
            build_npm_package.AGENT_RUNTIME_ROOT = Path(temp)
            try:
                pins = build_npm_package.pinned_lock_dependencies()
            finally:
                build_npm_package.AGENT_RUNTIME_ROOT = original
        self.assertEqual(
            pins,
            {
                "@unieai/rabi": "0.2.2-rc.5",
                "@unieai/rabi-base": "0.2.2-rc.5",
                "string-width-cjs": "npm:string-width@4.2.3",
                "zod": "4.6.7",
            },
        )

    def test_stage_agent_runtime_ships_the_browser_runtime(self) -> None:
        # `unieai browser` runs bin/unieai-browser.mjs, and its install copies
        # the extension out of the package for the browser to load: the
        # extension ships whole, every file type, minus tests.
        def tree(root: Path) -> dict[str, bytes]:
            return {
                path.relative_to(root).as_posix(): path.read_bytes()
                for path in root.rglob("*")
                if path.is_file()
                and not path.name.endswith(".test.mjs")
                and "node_modules" not in path.parts
            }

        with tempfile.TemporaryDirectory() as temp:
            # Raises on a staged module whose relative import was left out.
            build_npm_package.stage_agent_runtime(Path(temp))
            staged = Path(temp) / "agent-runtime"
            self.assertTrue((staged / "bin" / "unieai-browser.mjs").is_file())
            self.assertTrue((staged / "src" / "unieai-browser").is_dir())
            extension = tree(staged / "browser-extension")
            self.assertIn("manifest.json", extension)
            self.assertEqual(
                extension,
                tree(build_npm_package.AGENT_RUNTIME_ROOT / "browser-extension"),
            )
            self.assertEqual(sorted(staged.rglob("*.test.mjs")), [])

    def test_pinned_lock_dependencies_pins_the_real_lockfile(self) -> None:
        pins = build_npm_package.pinned_lock_dependencies()
        self.assertIn("@unieai/rabi", pins)
        unpinned = {name: spec for name, spec in pins.items() if not spec.split("@")[-1][:1].isdigit()}
        self.assertEqual(unpinned, {})
        self.assertGreater(len([name for name in pins if not name.startswith("@unieai/")]), 100)

if __name__ == "__main__":
    unittest.main()
