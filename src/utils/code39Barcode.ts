/**
 * code39Barcode.ts
 *
 * Code 39 (aka "3 of 9") support for the prep-station label PDF, built for
 * the "BC 3 of 9 Light" barcode font family (classic BC C39 3 of 9 —
 * "Light" is one of its weights).
 *
 * Two rendering paths, chosen automatically by buildPrepLabelPdf:
 *
 *   1. Font file found (PREP_LABEL_BARCODE_FONT_PATH env var → config/
 *      folder → C:\Windows\Fonts) → the barcode text is drawn with that
 *      font, embedded into the PDF (pdf-lib + fontkit).
 *      Embedding matters: the *printer* needs the glyph outlines — a font
 *      that merely exists on the server (or a non-embedded reference)
 *      prints substituted/garbled glyphs or nothing at all. Code 39 fonts
 *      render each character as bars and carry the inter-character gap in
 *      the glyph advance, so plain text drawing is all that's needed.
 *
 *   2. Font file not found → vector fallback: the barcode is drawn as PDF
 *      rectangles (bar/space pattern from the symbology spec) with the
 *      human-readable text underneath. Looks slightly
 *      different, scans identically.
 *
 * Code 39 reference (ISO/IEC 16388):
 *   - Character set: A-Z, 0-9, and - . space $ / + % (43 chars)
 *   - Every character = 9 elements (5 bars + 4 spaces), exactly 3 wide
 *   - Data is delimited by * (start/stop) on both sides
 *   - Discrete symbology: a narrow inter-character gap separates characters
 *   - No check digit required
 *
 * Encoding table source: the widely-deployed JsBarcode implementation
 * (github.com/lindell/JsBarcode, src/barcodes/CODE39). Each value is the
 * symbol's module bitmap (bar=1/space=0, narrow=1 module, wide=3 modules)
 * as a decimal number; the per-element wide/narrow flags are derived by
 * run-length decoding at module load, so there are no hand-transcribed
 * bar patterns to get wrong. tests/unit/documentPrinterService.test.ts validates
 * the decoded table against the spec invariants (9 elements, 5 bars,
 * 4 spaces, exactly 3 wide).
 */

import fs from "fs";
import path from "path";

// ─── character set ───────────────────────────────────────────────────────────

/** The characters Code 39 can encode (plus the * start/stop delimiter). */
const CODE39_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%";

/**
 * Per-character module bitmap as a decimal number (see file comment). Index
 * into this record = the character itself; "*" is the start/stop pattern.
 */
const CODE39_ENCODINGS: Record<string, number> = {
    "0": 20957,
    "1": 29783,
    "2": 23639,
    "3": 30485,
    "4": 20951,
    "5": 29813,
    "6": 23669,
    "7": 20855,
    "8": 29789,
    "9": 23645,
    A: 29975,
    B: 23831,
    C: 30533,
    D: 22295,
    E: 30149,
    F: 24005,
    G: 21623,
    H: 29981,
    I: 23837,
    J: 22301,
    K: 30023,
    L: 23879,
    M: 30545,
    N: 22343,
    O: 30161,
    P: 24017,
    Q: 21959,
    R: 30065,
    S: 23921,
    T: 22385,
    U: 29015,
    V: 18263,
    W: 29141,
    X: 17879,
    Y: 29045,
    Z: 18293,
    "-": 17783,
    ".": 29021,
    " ": 18269,
    $: 17477,
    "/": 17489,
    "+": 17681,
    "%": 20753,
    "*": 35770, // start/stop — its decimal includes the trailing gap bit
};

/**
 * Decodes one character's bitmap into its 9 element widths in "narrow
 * units" (1 = narrow, 2.5 = wide — the classic BC 3of9 "Light" ratio; the
 * spec allows wide:narrow between 2:1 and 3:1). Elements alternate
 * bar, space, bar, ... starting with a bar.
 */
function elementsFor(ch: string): number[] {
    let bits = (CODE39_ENCODINGS[ch] ?? CODE39_ENCODINGS["-"]!).toString(2);
    // "*" is stored with its trailing inter-character gap bit — strip it.
    if (bits.length === 16) bits = bits.slice(0, 15);
    bits = bits.padStart(15, "0"); // 6 narrow + 3 wide(3×) = 15 modules

    const runs = bits.match(/1+|0+/g) ?? [];
    if (runs.length !== 9) {
        // Can only happen if CODE39_ENCODINGS is corrupted — fall back to
        // the "-" pattern rather than emitting a broken symbol.
        return elementsFor("-");
    }
    // narrow = 1 module, wide = 3 modules → scale wide to 2.5 units
    return runs.map((run) => (run.length > 1 ? 2.5 : 1));
}

// Pre-decode once at module load (44 chars + "*").
const CODE39_ELEMENTS: Record<string, number[]> = Object.fromEntries(
    Object.keys(CODE39_ENCODINGS).map((ch) => [ch, elementsFor(ch)]),
);

/**
 * Replaces anything outside Code 39's character set with '-' and uppercases
 * the result. Returns an empty string for empty input so callers can skip
 * the barcode block entirely instead of printing a lone "*" pair.
 */
export function sanitizeCode39(input: string): string {
    return input
        .toUpperCase()
        .split("")
        .map((ch) => (CODE39_CHARS.includes(ch) ? ch : "-"))
        .join("");
}

// ─── symbol geometry ─────────────────────────────────────────────────────────

export interface Code39Geometry {
    /** element widths in points, alternating bar/space starting with a bar */
    elementWidths: number[];
    /** human-readable content incl. the * delimiters */
    text: string;
    /** total symbol width in points (incl. inter-character gaps) */
    totalWidth: number;
}

/**
 * Computes the full geometry of a Code 39 symbol for `data` with the given
 * narrow-element width in points. Wide elements are 2.5× narrow and each
 * character is followed by a narrow inter-character gap (part of the spec).
 */
export function code39Geometry(data: string, narrowPt: number): Code39Geometry {
    const text = `*${sanitizeCode39(data)}*`;
    const elementWidths: number[] = [];

    for (const ch of text) {
        const elements = CODE39_ELEMENTS[ch] ?? CODE39_ELEMENTS["-"]!;
        for (const units of elements) {
            elementWidths.push(units * narrowPt);
        }
        elementWidths.push(narrowPt); // inter-character gap (a space)
    }

    return {
        elementWidths,
        text,
        totalWidth: elementWidths.reduce((a, b) => a + b, 0),
    };
}

// ─── font discovery ──────────────────────────────────────────────────────────

const FONT_CANDIDATES = [
    "BC C39 3 of 9 Light.ttf",
    "BC C39 3 of 9 Light Narrow.ttf",
    "bc c39 3 of 9 light.ttf",
    "BC3OF9L.TTF",
    "bcc3939l.ttf",
    "c39light.ttf",
];

/**
 * Looks for the BC 3of9 Light font file — see findFontFile. Returns null
 * when nothing is found (the caller falls back to vector bars).
 */
export function findCode39FontFile(): string | null {
    return findFontFile(
        process.env.PREP_LABEL_BARCODE_FONT_PATH,
        FONT_CANDIDATES,
    );
}

/**
 * Looks for a font file: the explicit path (usually an env var) first, then
 * each of `names` in the backend's config/ folder, then in the standard
 * Windows font directories. Returns null when nothing is found.
 */
export function findFontFile(
    explicitPath: string | undefined,
    names: string[],
): string | null {
    const candidates: string[] = [];

    if (explicitPath) {
        candidates.push(explicitPath);
    }

    // When packaged as a standalone .exe (pkg), __dirname isn't dist/ —
    // same pattern as labelPrintingService.ts's cfgDir.
    const cfgDir = (process as any).pkg
        ? path.join(path.dirname(process.execPath), "config")
        : path.join(__dirname, "../../config");
    for (const name of names) {
        candidates.push(path.join(cfgDir, name));
    }

    const windowsFonts = [
        process.env.windir ? path.join(process.env.windir, "Fonts") : "",
        "C:\\Windows\\Fonts",
    ].filter(Boolean) as string[];
    for (const dir of windowsFonts) {
        for (const name of names) {
            candidates.push(path.join(dir, name));
        }
    }

    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate)) return candidate;
        } catch {
            // unreadable path — keep looking
        }
    }
    return null;
}

/**
 * Safety net for characters a font can't draw (a built-in PDF font has
 * only WinAnsi glyphs, so č/ř/ď/ť/ň would make pdf-lib throw). Such a
 * character falls back to its base letter (ř → r), else "?".
 */
export function toFontSafeText(text: string, supported: Set<number>): string {
    let out = "";
    for (const ch of text) {
        if (supported.has(ch.codePointAt(0)!)) {
            out += ch;
            continue;
        }
        const base = ch.normalize("NFD")[0] ?? "";
        out += supported.has(base.codePointAt(0) ?? -1) ? base : "?";
    }
    return out;
}
