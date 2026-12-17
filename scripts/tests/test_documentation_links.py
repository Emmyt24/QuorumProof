"""Regression tests for local Markdown cross-references."""

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LINK = re.compile(r"\[([^\]]+)\]\(([^)\s]+)\)")


class DocumentationLinksTest(unittest.TestCase):
    def test_guide_references_resolve_from_each_source(self):
        # Include both the original filenames and their replacements (#2014).
        guides = {
            "trust-slices.md": "quorum-slice-guide.md",
            "zk-verification.md": "zk-verification-implementation.md",
            "credential-expiry.md": "sbt-lifecycle.md",
            "formal-verification-guide.md": "formal-verification.md",
        }
        filenames = set(guides) | set(guides.values())
        sources = [
            *(ROOT / "docs").rglob("*.md"),
            ROOT / "contracts/zk_verifier/TESTING.md",
            ROOT / "formal-verification/README.md",
        ]
        referenced = set()
        for source in sources:
            for _, href in LINK.findall(source.read_text(encoding="utf-8")):
                path = Path(href.partition("#")[0])
                if "://" in href or path.name not in filenames:
                    continue
                referenced.add(guides.get(path.name, path.name))
                with self.subTest(source=source.relative_to(ROOT), href=href):
                    self.assertTrue((source.parent / path).is_file(), f"Missing guide {href}")

        self.assertEqual(referenced, set(guides.values()))
