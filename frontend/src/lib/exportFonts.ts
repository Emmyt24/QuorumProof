// Fonts used by the printable credential export. They are bundled with the
// app and inlined as data URIs at build time, so an exported page renders the
// same offline and never requests a font from a third-party host.
//
// This module is loaded on demand (see exportToPDF in exportUtils.ts) so the
// font data stays out of the main bundle.

import inter400 from '@fontsource/inter/files/inter-latin-400-normal.woff2?inline';
import inter500 from '@fontsource/inter/files/inter-latin-500-normal.woff2?inline';
import inter600 from '@fontsource/inter/files/inter-latin-600-normal.woff2?inline';
import inter700 from '@fontsource/inter/files/inter-latin-700-normal.woff2?inline';
import jetbrainsMono400 from '@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2?inline';
import jetbrainsMono500 from '@fontsource/jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff2?inline';

interface FontFace {
  family: string;
  weight: number;
  src: string;
}

const FONT_FACES: FontFace[] = [
  { family: 'Inter', weight: 400, src: inter400 },
  { family: 'Inter', weight: 500, src: inter500 },
  { family: 'Inter', weight: 600, src: inter600 },
  { family: 'Inter', weight: 700, src: inter700 },
  { family: 'JetBrains Mono', weight: 400, src: jetbrainsMono400 },
  { family: 'JetBrains Mono', weight: 500, src: jetbrainsMono500 },
];

/** CSS @font-face rules for the export template, with fonts inlined. */
export function exportFontFaceCss(): string {
  return FONT_FACES.map(
    (f) =>
      `@font-face { font-family: '${f.family}'; font-style: normal; font-weight: ${f.weight}; font-display: block; src: url(${f.src}) format('woff2'); }`,
  ).join('\n    ');
}
