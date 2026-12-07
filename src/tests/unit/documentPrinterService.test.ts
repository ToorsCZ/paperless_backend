import zlib from "zlib";
import { PDFDocument } from "pdf-lib";
import {
    buildPrepLabelPdf,
    buildPdfFromPng,
    prepLabelLines,
    applyDuplexToBuffer,
    parsePbmRaw,
    pbmRawToZplLabel,
    zplCompressRow,
    splitPbmRawPages,
} from "../../services/documentPrinterService";
import { code39Geometry, sanitizeCode39 } from "../../utils/code39Barcode";

const pageSizes = async (pdf: Buffer) =>
    (await PDFDocument.load(pdf)).getPages().map((p) => {
        const { width, height } = p.getSize();
        return [Number(width.toFixed(2)), Number(height.toFixed(2))];
    });

describe("prepLabelLines", () => {
    const at = new Date(2026, 9, 1, 8, 5);
    const texts = (lines: { text: string }[]) => lines.map((l) => l.text);

    it("a single-door label has no door counter", () => {
        expect(
            texts(prepLabelLines("P1", "10", "Jan Novak", null, 1, 1, at)),
        ).not.toContain("VRATA");
    });

    it("numbers the door against the whole order", () => {
        const t = texts(
            prepLabelLines("P1", "10", "Jan Novak", null, 2, 3, at),
        );
        expect(t).toContain("VRATA");
        expect(t).toContain("2/3");
    });

    it("moves POZICE down when the sales order is shown", () => {
        const withSo = prepLabelLines("P1", "10", "Jan Novak", "SO1", 1, 1, at);
        expect(withSo.find((l) => l.text === "POZICE")?.y).toBe(122);
        expect(
            prepLabelLines("P1", "10", "Jan Novak", null, 1, 1, at).find(
                (l) => l.text === "POZICE",
            )?.y,
        ).toBe(76);
    });

    it("keeps Czech letters and stamps the given time", () => {
        const t = texts(
            prepLabelLines("P1", "10", "Jiří Čermák", null, 1, 1, at),
        );
        expect(t).toContain("Připravil: Jiří Čermák");
        expect(t.join("\n")).toContain(at.toLocaleDateString("cs-CZ"));
    });
});

describe("buildPrepLabelPdf", () => {
    // 100 mm = 283.46 pt, 130 mm = 368.50 pt (1 mm = 72/25.4 pt) — Godex EZ2250i stock
    it("prints one 100 × 130 mm page per door", async () => {
        expect(
            await pageSizes(await buildPrepLabelPdf("P1", "10", "Jan Novak")),
        ).toEqual([[283.46, 368.5]]);
        expect(
            await pageSizes(
                await buildPrepLabelPdf("P1", "10", "Jan Novak", 3),
            ),
        ).toHaveLength(3);
    });

    it("reprints only the chosen doors", async () => {
        const pdf = await buildPrepLabelPdf(
            "P1",
            "10",
            "Jan Novak",
            20,
            null,
            null,
            {
                cycles: [3, 17],
                printedAt: new Date(2026, 9, 1, 8, 5),
            },
        );
        expect(await pageSizes(pdf)).toHaveLength(2);
    });

    it("handles Czech names and project numbers outside the Code 39 alphabet", async () => {
        const pdf = await buildPrepLabelPdf(
            "čč/12.5",
            "10",
            "Žofie Šťastná Dvořáková",
            1,
            "602969",
            null,
        );
        expect(await pageSizes(pdf)).toHaveLength(1);
    });
});

// The vector Code 39 renderer must produce a spec-conformant symbol —
// these tests pin the invariants an actual scanner depends on.
describe("code39 vector encoding", () => {
    it("every character is 9 elements (5 bars + 4 spaces) with exactly 3 wide", () => {
        const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%*";
        for (const ch of chars) {
            const geo = code39Geometry(ch, 1);
            // Last element in the returned list is the inter-character gap
            // (a narrow space), so the character itself is the 9 before it.
            const elements = geo.elementWidths.slice(0, 9);
            expect(elements).toHaveLength(9);
            const bars = elements.filter((_, i) => i % 2 === 0);
            const spaces = elements.filter((_, i) => i % 2 === 1);
            expect(bars).toHaveLength(5);
            expect(spaces).toHaveLength(4);
            expect(elements.filter((w) => w > 1)).toHaveLength(3);
        }
    });

    it("start and stop patterns are identical and flank the data", () => {
        const geo = code39Geometry("A1", 1);
        const first = geo.elementWidths.slice(0, 9).join(",");
        const last = geo.elementWidths.slice(-10, -1).join(",");
        expect(first).toBe(last); // * ... *
        expect(geo.text).toBe("*A1*");
    });

    it("wide elements are 2.5× narrow (the BC 3of9 Light ratio)", () => {
        const geo = code39Geometry("1", 2);
        for (const w of geo.elementWidths) {
            expect([2, 5]).toContain(w); // narrow=2, wide=2.5×2=5
        }
    });

    it("sanitizeCode39 uppercases and replaces unsupported characters", () => {
        expect(sanitizeCode39("z-253_065a")).toBe("Z-253-065A");
        expect(sanitizeCode39("ěščřžýáíé")).toBe("---------");
        expect(sanitizeCode39("")).toBe("");
        expect(sanitizeCode39("abc$+/%. ")).toBe("ABC$+/%. ");
    });
});

// ─── duplex buffer injection ──────────────────────────────────────────────────

const FAKE_PCLXL = Buffer.from("\x1b E hello pclxl data", "ascii");
const FAKE_PCL5 = Buffer.from("\x1b E hello pcl5 data", "ascii");
const FAKE_PS = Buffer.from("%!PS Adobe... data", "ascii");

describe("applyDuplexToBuffer", () => {
    describe("duplex disabled", () => {
        it("returns the buffer unchanged regardless of device", () => {
            for (const device of ["pxlmono", "pxlcolor", "ljet4", "ps2write"]) {
                const result = applyDuplexToBuffer(
                    FAKE_PCLXL,
                    device,
                    false,
                    "LONGEDGE",
                );
                expect(result).toBe(FAKE_PCLXL); // exact same reference
            }
        });
    });

    describe("pxlmono (PCL-XL) duplex", () => {
        it("prepends a PJL header with DUPLEX=ON and BINDING=LONGEDGE", () => {
            const result = applyDuplexToBuffer(
                FAKE_PCLXL,
                "pxlmono",
                true,
                "LONGEDGE",
            );
            const text = result.toString("ascii");
            expect(text).toMatch(/\x1b%-12345X/);
            expect(text).toContain("@PJL SET DUPLEX=ON");
            expect(text).toContain("@PJL SET BINDING=LONGEDGE");
            expect(text).toContain("@PJL ENTER LANGUAGE=PCLXL");
            expect(text.endsWith(FAKE_PCLXL.toString("ascii"))).toBe(true);
        });

        it("uses BINDING=SHORTEDGE when configured", () => {
            const result = applyDuplexToBuffer(
                FAKE_PCLXL,
                "pxlmono",
                true,
                "SHORTEDGE",
            );
            const text = result.toString("ascii");
            expect(text).toContain("@PJL SET BINDING=SHORTEDGE");
        });

        it("produces a longer buffer than the original (header was prepended)", () => {
            const result = applyDuplexToBuffer(
                FAKE_PCLXL,
                "pxlmono",
                true,
                "LONGEDGE",
            );
            expect(result.length).toBeGreaterThan(FAKE_PCLXL.length);
        });

        it("ends with the original PCL-XL payload unchanged", () => {
            const result = applyDuplexToBuffer(
                FAKE_PCLXL,
                "pxlmono",
                true,
                "LONGEDGE",
            );
            const suffix = result.slice(result.length - FAKE_PCLXL.length);
            expect(suffix.equals(FAKE_PCLXL)).toBe(true);
        });

        it("pxlcolor uses the same PJL approach as pxlmono", () => {
            const result = applyDuplexToBuffer(
                FAKE_PCLXL,
                "pxlcolor",
                true,
                "LONGEDGE",
            );
            const text = result.toString("ascii");
            expect(text).toContain("@PJL SET DUPLEX=ON");
            expect(text).toContain("@PJL ENTER LANGUAGE=PCLXL");
        });
    });

    describe("ljet4 (PCL5) duplex", () => {
        it("prepends ESC&l2S for long-edge duplex", () => {
            const result = applyDuplexToBuffer(
                FAKE_PCL5,
                "ljet4",
                true,
                "LONGEDGE",
            );
            const text = result.toString("ascii");
            expect(text.startsWith("\x1b&l2S")).toBe(true);
            expect(text.endsWith(FAKE_PCL5.toString("ascii"))).toBe(true);
        });

        it("prepends ESC&l1S for short-edge (landscape) duplex", () => {
            const result = applyDuplexToBuffer(
                FAKE_PCL5,
                "ljet4",
                true,
                "SHORTEDGE",
            );
            const text = result.toString("ascii");
            expect(text.startsWith("\x1b&l1S")).toBe(true);
        });
    });

    describe("ps2write (PostScript) duplex", () => {
        it("returns the buffer unchanged — duplex is handled by gs args, not byte prepending", () => {
            const result = applyDuplexToBuffer(
                FAKE_PS,
                "ps2write",
                true,
                "LONGEDGE",
            );
            expect(result).toBe(FAKE_PS);
        });
    });
});

// ─── Zebra ZPL rendering (raster) ───────────────────────────────────────────

/** Hand-builds a raw PBM (P4) buffer the same shape Ghostscript's pbmraw
 * device would produce — magic, "width height" header, then packed 1bpp
 * row data (MSB-first, each row padded to a whole byte). */
function makePbmRaw(width: number, height: number, rows: number[]): Buffer {
    return Buffer.concat([
        Buffer.from(`P4\n${width} ${height}\n`, "ascii"),
        Buffer.from(rows),
    ]);
}

describe("parsePbmRaw", () => {
    it("parses width/height and the packed pixel data", () => {
        // 8×2 image: row1 = 11110000, row2 = 00001111
        const pbm = makePbmRaw(8, 2, [0xf0, 0x0f]);
        const { width, height, data } = parsePbmRaw(pbm);
        expect(width).toBe(8);
        expect(height).toBe(2);
        expect(data.equals(Buffer.from([0xf0, 0x0f]))).toBe(true);
    });

    it("pads each row to a whole byte for widths not a multiple of 8", () => {
        // 10×1 image → 2 bytes/row even though only 10 bits are meaningful
        const pbm = makePbmRaw(10, 1, [0xff, 0xc0]);
        const { width, height, data } = parsePbmRaw(pbm);
        expect(width).toBe(10);
        expect(height).toBe(1);
        expect(data.length).toBe(2);
    });

    it("throws on a buffer that isn't a raw PBM (P4)", () => {
        expect(() => parsePbmRaw(Buffer.from("P5\n8 2\n", "ascii"))).toThrow();
    });
});

describe("splitPbmRawPages", () => {
    it("splits a Ghostscript multi-page pbmraw stream into one buffer per page", () => {
        // Same shape Ghostscript emits for a multi-page PDF: N "P4\nW H\n<data>"
        // images concatenated back-to-back with no separator.
        const page1 = makePbmRaw(8, 2, [0xf0, 0x0f]);
        const page2 = makePbmRaw(8, 1, [0xaa]);
        const page3 = makePbmRaw(16, 1, [0xff, 0x00]);
        const stream = Buffer.concat([page1, page2, page3]);

        const pages = splitPbmRawPages(stream);

        expect(pages).toHaveLength(3);
        expect(
            parsePbmRaw(pages[0]!).data.equals(Buffer.from([0xf0, 0x0f])),
        ).toBe(true);
        expect(parsePbmRaw(pages[1]!).data.equals(Buffer.from([0xaa]))).toBe(
            true,
        );
        expect(
            parsePbmRaw(pages[2]!).data.equals(Buffer.from([0xff, 0x00])),
        ).toBe(true);
    });

    it("returns a single page for a single-page stream", () => {
        const stream = makePbmRaw(8, 2, [0xf0, 0x0f]);
        expect(splitPbmRawPages(stream)).toHaveLength(1);
    });
});

// A w×h black grayscale PNG.
function makePng(w: number, h: number): Buffer {
    const chunk = (type: string, data: Buffer) => {
        const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(zlib.crc32(body));
        return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; // bit depth; colour type 0 = gray
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", zlib.deflateSync(Buffer.alloc((w + 1) * h))), // filter byte 0 + pixels per row
        chunk("IEND", Buffer.alloc(0)),
    ]);
}

describe("buildPdfFromPng", () => {
    it("uses the image's own size at 96 DPI", async () => {
        // 200×100 px @ 96 dpi = 150×75 pt
        expect(
            await pageSizes(await buildPdfFromPng(makePng(200, 100))),
        ).toEqual([[150, 75]]);
    });

    it("puts the image on the given page size when fitting", async () => {
        const pdf = await buildPdfFromPng(makePng(200, 100), {
            width: 283.46,
            height: 368.5,
        });
        expect(await pageSizes(pdf)).toEqual([[283.46, 368.5]]);
    });
});

describe("pbmRawToZplLabel", () => {
    it("wraps the bitmap in a ^XA...^XZ label sized via ^PW/^LL", () => {
        const pbm = makePbmRaw(8, 2, [0xf0, 0x0f]);
        const zpl = pbmRawToZplLabel(pbm).toString("ascii");

        expect(zpl).toContain("^XA");
        expect(zpl).toContain("^PW8");
        expect(zpl).toContain("^LL2");
        expect(zpl.trim().endsWith("^XZ")).toBe(true);
    });

    // Decodes ZPL ASCII-compressed ^GFA data back to plain hex, row by row.
    const expand = (data: string, bytesPerRow: number) => {
        const width = bytesPerRow * 2;
        let prev = "";
        return data
            .split("\n")
            .map((line) => {
                if (line === ":") return prev;
                let row = "";
                let count = 0;
                for (const ch of line) {
                    if (ch >= "G" && ch <= "Y")
                        count += ch.charCodeAt(0) - 0x46;
                    else if (ch >= "g" && ch <= "z")
                        count += (ch.charCodeAt(0) - 0x66) * 20;
                    else if (ch === ",") row = row.padEnd(width, "0");
                    else ((row += ch.repeat(count || 1)), (count = 0));
                }
                return (prev = row);
            })
            .join("");
    };
    const gfa = (zpl: string) =>
        zpl.match(/\^GFA,(\d+),(\d+),(\d+),([^\^]*)\n\^FS/)!;

    it("by default (QR stickers on the Godex) sends plain hex, exactly as before", () => {
        expect(
            pbmRawToZplLabel(makePbmRaw(8, 2, [0xf0, 0x0f])).toString("ascii"),
        ).toContain("^GFA,2,2,1,F00F\n^FS");
        expect(
            pbmRawToZplLabel(
                makePbmRaw(16, 3, [0xff, 0x00, 0x0f, 0xf0, 0xaa, 0x55]),
            ).toString("ascii"),
        ).toContain("^GFA,6,6,2,FF000FF0AA55\n^FS");
    });

    it("puts the packed pixel bytes into ^GFA (same bit convention, no inversion)", () => {
        const zpl = pbmRawToZplLabel(
            makePbmRaw(8, 2, [0xf0, 0x0f]),
            true,
        ).toString("ascii");
        const m = gfa(zpl);
        expect(m.slice(1, 4)).toEqual(["2", "2", "1"]);
        expect(expand(m[4]!, 1)).toBe("F00F");
    });

    it("computes byte-per-row / total-byte counts correctly for a wider bitmap", () => {
        const zpl = pbmRawToZplLabel(
            makePbmRaw(16, 3, [0xff, 0x00, 0x0f, 0xf0, 0xaa, 0x55]),
            true,
        ).toString("ascii");
        const m = gfa(zpl);
        expect(m.slice(1, 4)).toEqual(["6", "6", "2"]);
        expect(expand(m[4]!, 2)).toBe("FF000FF0AA55");
    });

    it("compresses a label-sized bitmap losslessly to a fraction of its size", () => {
        // 800×1040 like a prep label: mostly white, a few black blocks and stripes.
        const w = 800,
            h = 1040,
            bpr = w / 8;
        const bytes: number[] = [];
        for (let y = 0; y < h; y++)
            for (let x = 0; x < bpr; x++)
                bytes.push(
                    y > 100 && y < 300 && x > 10 && x < 60
                        ? 0xff
                        : y % 97 === 0
                          ? 0xaa
                          : (x * 7 + y) % 251 === 0
                            ? 0x3c
                            : 0x00,
                );
        const zpl = pbmRawToZplLabel(makePbmRaw(w, h, bytes), true).toString(
            "ascii",
        );
        const m = gfa(zpl);
        expect(expand(m[4]!, bpr)).toBe(
            Buffer.from(bytes).toString("hex").toUpperCase(),
        );
        expect(zpl.length).toBeLessThan((bpr * h * 2) / 4);
    });

    it("encodes long runs with count letters (g..z, G..Y)", () => {
        expect(zplCompressRow("F".repeat(25) + "0".repeat(5))).toBe("gKF,");
        expect(zplCompressRow("A".repeat(460) + "B")).toBe("ziAB"); // 400 + 60
        expect(zplCompressRow("0".repeat(10))).toBe(",");
    });
});
