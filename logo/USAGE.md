# SiteAudit logo — short usage guide

## 1. The idea

The mark is a small bar chart. Three pages of a report stand on one baseline.
The tallest bar has lost its top. The gap is the finding: the points the audit
found, held apart from the bar. The detached top is the idea. Do not remove it,
do not join it back.

Shape rules: bars 44 units wide, gaps 24, corner radius 8, one baseline, one
56-unit break. Page unit = 8. Keep the proportions; scale the whole mark only.

## 2. Files

| File | Use |
|---|---|
| `final/score-bars-ink.svg` | master, one colour (default) |
| `final/score-bars-brand.svg` | two-colour version (amber top) |
| `final/score-bars-white.svg` | reversed, for dark backgrounds |
| `final/score-bars-small.svg` | 16 px cut: 3 bars, no top, thicker |
| `final/lockup-horizontal.svg` | symbol + wordmark, default lockup |
| `final/lockup-stacked.svg` | square formats, social avatar, merch |
| `final/wordmark.svg` | name only, when the mark is already near |
| `final/app-icon.svg` | 512 px app icon, dark tile |
| `final/app-icon-maskable.svg` | Android maskable, full-bleed |
| `icons/` | favicon.ico, PNG sizes, `site.webmanifest`, `head-snippet.html` |

**Before handover:** the wordmark is set in Geist (SIL Open Font Licence) as live
text. Outline it to paths in Illustrator, Inkscape or Figma. The licence allows
logo use, but outlines keep the letters exact on every machine.

## 3. Colour

| Name | HEX | RGB | CMYK (approx.) | Use |
|---|---|---|---|---|
| Ink | `#0A0A0A` | 10 10 10 | 0 0 0 96 | bars, wordmark, default |
| Amber | `#B45309` | 180 83 9 | 0 54 95 29 | the lost top only |
| White | `#FFFFFF` | 255 255 255 | 0 0 0 0 | reversed version |
| Paper | `#FFFFFF` | 255 255 255 | 0 0 0 0 | default background |

- Default: ink on white. Two colours: ink bars, amber top. Keep amber for the top only.
- On dark: the white version on `#0A0A0A`. One colour only.
- One colour for print, embroidery, stamps: ink, or white on dark.
- Never colour one bar differently from the others. The break carries the meaning,
  not the colour.
- The mark must stay clear in greyscale. Check it on a black-and-white printer.

## 4. Clear space and minimum size

- **Clear space**: the width of one bar (44 units = 17 % of the mark width) on all
  four sides. No text, no edge, no other logo inside it.
- **Minimum size**: 24 px for the full mark. Below 24 px use `score-bars-small.svg`.
- **Wordmark minimum**: 64 px wide for the horizontal lockup, 96 px for the stacked one.
- **Lockup spacing**: gap between symbol and wordmark = 40 units at symbol height 176.
  Keep the symbol height at 68 % of the type size.
- The wordmark is one colour. Do not split it into two tones.
- Do not stretch, rotate, or re-space the bars. Do not add shadows, gradients or outlines.

## 5. Backgrounds and misuse

Approved: white, `#FAFAFA`, `#0A0A0A`, and photos at 40 % black overlay (white mark).
Avoid: mid-grey, bright colour blocks, busy patterns.

Do not:
- join the detached top back onto the bar;
- move the top to the left or make two broken bars;
- use the 16 px cut at large sizes;
- set the wordmark in another font, or as "SITEAUDIT" / "Site Audit";
- put the mark inside a circle or a second rounded tile.

## 6. Web use

Copy the files from `icons/` to the site root and paste `head-snippet.html` into
`<head>`. The ICO holds 16, 32 and 48 px. The app icons are opaque; the favicons
are transparent.

## 7. Trademark

This mark was not cleared. Before you use it commercially, run a trademark search
in your class and a reverse image search. Keep the search result with your files.
