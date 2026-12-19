# Third-Party Notices

SignuDoc includes bundled third-party assets that remain under their own
licenses. The project license applies to SignuDoc's code, but it does not
replace the licenses for redistributed third-party files.

## Bundled third-party assets

### 1. Great Vibes font

- **Bundled path:** `src/assets/fonts/GreatVibes-Regular.ttf`, with web copies cut from it in `src/assets/fonts/web/GreatVibes-Regular-latin.woff2` and `GreatVibes-Regular-rest.woff2` (subset and converted to WOFF2 by `scripts/build-web-fonts.py`)
- **Used by:** `src/lib/services/pdf-fonts.ts` (typed signatures), `src/app/fonts.ts` (the typed-signature preview)
- **License:** SIL Open Font License 1.1
- **Full license text:** `src/assets/fonts/LICENSE-GreatVibes-OFL.txt`

### 2. Noto Sans fonts

- **Bundled paths:** `src/assets/fonts/NotoSans-Regular.ttf`, `src/assets/fonts/NotoSans-Bold.ttf`, with a web copy cut from the Regular in `src/assets/fonts/web/NotoSans-Regular-rest.woff2` (subset and converted to WOFF2 by `scripts/build-web-fonts.py`)
- **Source project:** https://github.com/notofonts/latin-greek-cyrillic (version 2.015, unhinted)
- **Used by:** `src/lib/services/pdf-fonts.ts` (text on signed PDFs and audit certificates), `src/app/fonts.ts` (letters a typed signature's script font lacks)
- **License:** SIL Open Font License 1.1
- **Full license text:** `src/assets/fonts/LICENSE-NotoSans-OFL.txt`

### 3. Noto Sans CJK JP font (modified)

- **Bundled path:** `src/assets/fonts/NotoSansCJKjp-Regular.ttf`
- **Source project:** https://github.com/notofonts/noto-cjk (`Sans/Variable/TTF/NotoSansCJKjp-VF.ttf`)
- **Used by:** `src/lib/services/pdf-fonts.ts` (Chinese, Japanese and Korean text)
- **License:** SIL Open Font License 1.1
- **Full license text:** `src/assets/fonts/LICENSE-NotoSansCJK-OFL.txt`
- **Notes:** This is a modified version: fixed at weight 400, with only the default glyph of each character kept. The license file records how it was made.

### 3a. Noto Sans Thai fonts

- **Bundled paths:** `src/assets/fonts/NotoSansThai-Regular.ttf`, `src/assets/fonts/NotoSansThai-Bold.ttf`, with a web copy cut from the Regular in `src/assets/fonts/web/NotoSansThai-Regular-thai.woff2` (subset and converted to WOFF2 by `scripts/build-web-fonts.py`)
- **Source project:** https://github.com/notofonts/thai (release `NotoSansThai-v2.002`, static TTFs, unmodified)
- **Used by:** `src/lib/services/pdf-fonts.ts` (Thai text on signed PDFs and audit certificates), `src/app/fonts.ts` (Thai text in the web pages, Regular only)
- **License:** SIL Open Font License 1.1
- **Full license text:** `src/assets/fonts/LICENSE-NotoSansThai-OFL.txt`

### 4. Mozilla PDF.js legacy worker asset

- **Bundled path:** `public/pdfjs/5.5.207/legacy/build/pdf.worker.min.mjs`
- **Source project:** Mozilla PDF.js
- **License:** Apache License 2.0
- **Full license text:** `LICENSES/Apache-2.0.txt`

### 5. PDF.js standard fonts - PDFium-derived Foxit font files

- **Bundled path:** `public/pdfjs/5.5.207/standard_fonts/Foxit*.pfb`
- **Source project:** Mozilla PDF.js standard font assets
- **License text already bundled at:** `public/pdfjs/5.5.207/standard_fonts/LICENSE_FOXIT`
- **Notes:** The bundled notice identifies these files under the PDFium Authors copyright and license terms distributed with PDF.js.

### 6. PDF.js standard fonts - Liberation Sans

- **Bundled path:** `public/pdfjs/5.5.207/standard_fonts/LiberationSans-*.ttf`
- **Source project:** Mozilla PDF.js standard font assets
- **License:** SIL Open Font License 1.1
- **License text already bundled at:** `public/pdfjs/5.5.207/standard_fonts/LICENSE_LIBERATION`

### 7. HarfBuzz WebAssembly subsetter

- **Bundled by:** `harfbuzzjs` (runtime asset `dist/harfbuzz-subset.wasm`)
- **Source project:** [HarfBuzz](https://github.com/harfbuzz/harfbuzz/tree/35f656a1a2bab548ea7f54a6dd3fba2b09680d14)
- **License:** Old MIT
- **Full license text:** `LICENSES/HarfBuzz-COPYING.txt`

## Notes

- Include this file and the referenced license texts in release archives and other redistributions of the repository contents.
- If additional third-party assets are vendored into the repository later, add them here alongside their license texts.
