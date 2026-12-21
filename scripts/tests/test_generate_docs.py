"""Regression #2007 — check generated Rustdoc against the committed API reference."""

import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


class GenerateDocsTest(unittest.TestCase):
    def test_generated_contract_docs(self):
        with tempfile.TemporaryDirectory() as tmp:
            workspace = Path(tmp)
            for name in ("Cargo.toml", "Cargo.lock"):
                shutil.copy(ROOT / name, workspace)
            (workspace / "contracts").symlink_to(ROOT / "contracts")
            target = workspace / "target"
            subprocess.run(
                ["bash", ROOT / "scripts/generate_docs.sh"],
                cwd=workspace,
                env={**os.environ, "CARGO_TARGET_DIR": str(target)},
                check=True,
            )

            docs = workspace / "docs/contracts"
            manifest = json.loads((docs / "version.json").read_text())
            self.assertRegex(manifest.pop("generated_at"), r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
            self.assertEqual(
                manifest,
                {
                    "version": "1.0.0",
                    "contracts": ["quorum_proof", "sbt_registry", "zk_verifier"],
                },
            )
            for package in manifest["contracts"]:
                index = docs / package / "index.html"
                original = target / "x86_64-unknown-linux-gnu/doc" / package / "index.html"
                self.assertTrue(index.stat().st_size)
                self.assertEqual(index.read_bytes(), original.read_bytes())

            # API.md documents a subset of methods. Rustdoc also includes
            # private items and SDK-generated methods, so allow extra anchors.
            reference = (ROOT / "contracts/quorum_proof/API.md").read_text()
            documented = set(re.findall(r"^### `(\w+)\(", reference, re.MULTILINE))
            self.assertTrue(documented, "No method headings found in API.md")
            page = docs / "quorum_proof/struct.QuorumProofContract.html"
            generated = set(re.findall(r'id="method\.(\w+)"', page.read_text()))
            self.assertEqual(documented - generated, set(), "Missing API.md methods")


if __name__ == "__main__":
    unittest.main()
