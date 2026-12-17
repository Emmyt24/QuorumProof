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

    def test_readme_navigation_targets(self):
        """Check both roadmap links, contributor guidance and the trust model (#2013)."""
        readme = ROOT / "README.md"
        content = readme.read_text(encoding="utf-8")
        links = LINK.findall(content)
        for label in ("Roadmap", "roadmap section", "Wave Contributors", "Trust Slice Model"):
            with self.subTest(label=label):
                destinations = [href for text, href in links if text == label]
                self.assertTrue(destinations, f"Missing README link for {label}")
                for href in destinations:
                    path, _, fragment = href.partition("#")
                    target = ROOT / path if path else readme
                    self.assertTrue(target.is_file(), f"Missing README destination {href}")
                    if target == readme:
                        self.assertTrue(fragment, f"Missing section in {href}")
                    if fragment:
                        # The README's emoji-prefixed headings retain the leading space
                        # as a hyphen in GitHub's generated section IDs.
                        headings = re.findall(
                            r"^#+ (.+)$", target.read_text(encoding="utf-8"), re.MULTILINE
                        )
                        anchors = {
                            re.sub(r"[^\w -]", "", title.lower()).replace(" ", "-")
                            for title in headings
                        }
                        self.assertIn(fragment, anchors, f"Missing section for {href}")
