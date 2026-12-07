/**
 * documentPrinterService.ts
 *
 * Shared "print to a network printer by IP" pipeline. Used by:
 *   - workstationService.ts   → PBOM/declaration/confirmation PDFs, always
 *                               via this pipeline to DOCUMENTS_PRINTER_HOST.
 *   - labelPrintingService.ts → QR stickers (PNG, wrapped into a one-page
 *                               PDF). For a ZPL-language workplace this is
 *                               only the RENDER step (renderPngAsZplLabel) —
 *                               the sticker is then sent over that
 *                               workplace's own label-printer connection, so
 *                               it comes out of the SAME printer as the
 *                               barcode label, not DOCUMENTS_PRINTER_HOST.
 *                               An EZPL-language workplace has no such path
 *                               yet and falls back to DOCUMENTS_PRINTER_HOST
 *                               (see labelPrintingService.printQrPng).
 *
 * Godex/Zebra label printing is otherwise unrelated and keeps its own
 * UNC-share config in labelPrintingService.ts.
 *
 * How it works:
 *   1. Ghostscript renders the PDF into the printer's native page-
 *      description language (PCL XL by default).
 *   2. The rendered bytes are streamed raw over a TCP socket to the
 *      printer's JetDirect/raw port (9100 by default) — no Windows
 *      printer object, driver, or spooler needed.
 *
 * Env vars:
 *   DOCUMENTS_PRINTER_HOST    printer's IP address (empty = dry run)
 *   DOCUMENTS_PRINTER_PORT    raw TCP port                (default: 9100)
 *   DOCUMENTS_PRINTER_DEVICE  gs output device: pxlmono | pxlcolor |
 *                             ljet4 | ps2write             (default: pxlmono)
 *   DOCUMENTS_PRINTER_DUPLEX  "true" to print double-sided, anything else
 *                             (or unset) for single-sided               (default: false)
 *   DOCUMENTS_PRINTER_BINDING "LONGEDGE" (default, flip on long/left edge,
 *                             normal portrait duplex) or "SHORTEDGE"
 *                             (flip on short/top edge, used for landscape)
 */

import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import crypto from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import { PDFDocument, PDFFont, PDFPage, StandardFonts, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { GHOSTSCRIPT_BIN } from "./pdfaService";
import { isPrintingEnabled } from "./printSettingsService";
import {
    code39Geometry,
    findCode39FontFile,
    findFontFile,
    sanitizeCode39,
    toFontSafeText,
} from "../utils/code39Barcode";

const execFileAsync = promisify(execFile);

/** Runs Ghostscript with `args` (rendering to -sOutputFile=-) and returns its stdout. */
export async function gs(
    args: string[],
    timeoutMs = 60_000,
    maxBufferMb = 50,
): Promise<Buffer> {
    const { stdout } = await execFileAsync(GHOSTSCRIPT_BIN, args, {
        timeout: timeoutMs,
        encoding: "buffer",
        maxBuffer: maxBufferMb * 1024 * 1024,
    });
    return stdout;
}

/**
 * Sends already-rendered printer-language bytes to a printer's raw TCP port.
 * Resolves once the bytes are written; the connection then closes after
 * closeDelayMs (see PREP_LABEL_CLOSE_DELAY_MS).
 */
export function sendRaw(
    host: string,
    port: number,
    data: Buffer,
    {
        name,
        timeoutMs,
        closeDelayMs = 0,
    }: { name: string; timeoutMs: number; closeDelayMs?: number },
): Promise<void> {
    return new Promise((resolve, reject) => {
        const socket = new net.Socket();
        socket.connect(port, host, () => {
            socket.write(data, (err?: Error | null) => {
                if (err) {
                    socket.destroy();
                    reject(err);
                } else {
                    resolve();
                    setTimeout(() => socket.end(), closeDelayMs);
                }
            });
        });
        socket.on("error", (err: Error) => {
            socket.destroy();
            reject(err);
        });
        socket.setTimeout(timeoutMs, () => {
            socket.destroy();
            reject(new Error(`${name} timed out`));
        });
    });
}

export const DOCUMENTS_PRINTER_HOST = process.env.DOCUMENTS_PRINTER_HOST || "";
export const DOCUMENTS_PRINTER_PORT = parseInt(
    process.env.DOCUMENTS_PRINTER_PORT || "9100",
    10,
);
export const DOCUMENTS_PRINTER_DEVICE =
    process.env.DOCUMENTS_PRINTER_DEVICE || "pxlmono";
export const DOCUMENTS_PRINTER_DUPLEX =
    process.env.DOCUMENTS_PRINTER_DUPLEX === "true";
export const DOCUMENTS_PRINTER_BINDING = (
    process.env.DOCUMENTS_PRINTER_BINDING || "LONGEDGE"
).toUpperCase() as "LONGEDGE" | "SHORTEDGE";
// DPI for Ghostscript rasterisation. Default 300 gives good quality for
// PBOM/declaration documents (text + line graphics) while being ~4× faster
// to render than the Ghostscript default of 600. Set to 600 if you need
// photo-quality output.
// Paper every documentation page is printed on. Pages of another size
// (A4 landscape, B4, 330x233 mm drawings…) are rotated and scaled to fit
// it instead of being cut off or making the printer ask for other paper.
// Empty = print each page at its own size (the old behaviour).
export const DOCUMENTS_PRINTER_PAPER =
    process.env.DOCUMENTS_PRINTER_PAPER ?? "a4";
export const DOCUMENTS_PRINTER_DPI = parseInt(
    process.env.DOCUMENTS_PRINTER_DPI || "300",
    10,
);

// 100 mm × 130 mm label stock in points (1 mm = 72/25.4 pt) — the prep
// label's own page size (see the "prep-station label PDF" section below),
// and also the physical media loaded in the ZPL-language label printers
// (e.g. Hardware's — EZPL ^W100/^Q130 in labelPrintingService.ts maps to
// the same ≈794 × 1033 dot canvas at 203 dpi). Exported so a QR sticker PNG
// can be fitted to this exact page size and printed on that SAME printer
// right after the barcode label (see renderPngAsZplLabel).
export const PREP_LABEL_PAGE_WIDTH_PT = 283.46;
export const PREP_LABEL_PAGE_HEIGHT_PT = 368.5;

// ─── Prep label printer (Godex / Zebra) ────────────────────────────────────────
// Separate printer config for the prep label (project number barcode, employee
// name, etc.) — these are thermal labels, not A4 documents on the HP. The
// prep label PDF is rendered and sent via raw TCP, same "no driver/spooler
// needed" approach as the documents printer but targeting a different
// machine — with one difference: unlike the HP and the Godex EZ2250i, a
// Zebra ZD230 has no PCL/PostScript engine at all, only its own ZPL command
// language, so a PCL-XL stream just makes it blink an error instead of
// printing. Set PREP_LABEL_PRINTER_DEVICE=zpl for that class of printer —
// see renderPdfToZplBuffer below — instead of a Ghostscript device name.
//
//   PREP_LABEL_PRINTER_HOST    printer IP address (empty = return PDF to mobile instead)
//   PREP_LABEL_PRINTER_PORT    raw TCP port                 (default: 9100)
//   PREP_LABEL_PRINTER_DEVICE  gs output device, or "zpl" for a Zebra
//                              ZPL-native printer (e.g. ZD230)   (default: pxlmono)
//   PREP_LABEL_PRINTER_DPI     render resolution            (default: 203)
//     203 DPI matches most Godex/Zebra desktop thermal printers' native
//     resolution. Use 300 if your model is 300 DPI (check the spec sheet) —
//     for "zpl" mode this must match the printer's actual configured DPI,
//     since ^PW/^LL are emitted in dots at that resolution.

export const PREP_LABEL_PRINTER_HOST =
    process.env.PREP_LABEL_PRINTER_HOST || "";
// How long the connection stays open after a prep label job is sent (see
// printPrepLabelBuffer) — the Zebra ZD230 drops whatever it hasn't printed
// yet when the connection closes (a 2-door job came out as 1 label); 5 s
// covers a multi-door job.
const PREP_LABEL_CLOSE_DELAY_MS = 5000;
export const PREP_LABEL_PRINTER_PORT = parseInt(
    process.env.PREP_LABEL_PRINTER_PORT || "9100",
    10,
);
export const PREP_LABEL_PRINTER_DEVICE =
    process.env.PREP_LABEL_PRINTER_DEVICE || "pxlmono";
export const PREP_LABEL_PRINTER_DPI = parseInt(
    process.env.PREP_LABEL_PRINTER_DPI || "203",
    10,
);

/**
 * Prepends duplex instructions to a rendered printer-language job buffer.
 *
 * Duplex support per printer language:
 *
 * pxlmono / pxlcolor (PCL-XL / PCL6, the default):
 *   A PJL (Printer Job Language) header goes before the PCL-XL data. PJL
 *   is a meta-language that HP-compatible printers process before handing
 *   the rest of the stream to the page-language parser. The UEL (Universal
 *   Exit Language) escape sequence \x1b%-12345X is the required preamble;
 *   the printer uses it to detect that what follows is PJL rather than raw
 *   PCL. ENTER LANGUAGE=PCLXL hands control back to the PCL-XL engine so
 *   the actual page content prints normally.
 *
 * ljet4 (PCL5):
 *   A PCL escape sequence sets the duplex mode. \x1b&l2S = duplex long-
 *   edge, \x1b&l1S = duplex short-edge. This goes at the very start of the
 *   stream (before any page data) and takes effect for the whole job.
 *
 * ps2write (PostScript):
 *   Ghostscript can embed the duplex request directly in the render step
 *   via -dDuplex=true and -dTumble=false/true — no byte prepending needed.
 *   This function returns the buffer unchanged for ps2write; the calling
 *   code adds the relevant gs args in renderPdfForPrinter() instead.
 */
export function applyDuplexToBuffer(
    data: Buffer,
    device: string,
    duplex: boolean,
    binding: "LONGEDGE" | "SHORTEDGE",
): Buffer {
    if (!duplex) return data;

    const normalizedDevice = device.toLowerCase();

    if (normalizedDevice === "pxlmono" || normalizedDevice === "pxlcolor") {
        // PJL header — must be the very first bytes in the TCP stream
        const pjlHeader = Buffer.from(
            `\x1b%-12345X` +
                `@PJL\n` +
                `@PJL SET DUPLEX=ON\n` +
                `@PJL SET BINDING=${binding}\n` +
                `@PJL ENTER LANGUAGE=PCLXL\n`,
            "ascii",
        );
        return Buffer.concat([pjlHeader, data]);
    }

    if (normalizedDevice === "ljet4") {
        // PCL5 escape: &l2S = duplex long-edge, &l1S = duplex short-edge
        const simplexCode = 2; // 2 = duplex long-edge (portrait flip on left)
        const shortEdgeCode = 1; // 1 = duplex short-edge (landscape flip on top)
        const code = binding === "SHORTEDGE" ? shortEdgeCode : simplexCode;
        const pclDuplex = Buffer.from(`\x1b&l${code}S`, "ascii");
        return Buffer.concat([pclDuplex, data]);
    }

    // ps2write: duplex is set as Ghostscript args in renderPdfForPrinter,
    // not as a byte header, so there's nothing to prepend here.
    return data;
}

// ─── Zebra ZPL rendering (raster) ───────────────────────────────────────────
//
// Ghostscript has no ZPL output device, so instead of typesetting each field
// in ZPL directly, the whole rendered page is rasterized to a 1-bit bitmap
// and wrapped in a single ZPL ^GFA "Graphic Field" command — the label
// prints as one image. This trades a little print sharpness on curves for
// reusing the exact same PDF-building code (and font/barcode rendering) that
// already exists for every other printer, with no per-field ZPL translation
// needed.
//
// Ghostscript's pbmraw device (raw Netpbm PBM, 1 bit/pixel, MSB-first, rows
// padded to a whole byte, 1=black/0=white) uses the exact same bit
// convention as ZPL's Graphic Field, so this is a direct hex re-encoding —
// no pixel inversion or bit-order shuffling needed.

/**
 * Parses a raw PBM (P4) buffer — as produced by Ghostscript's pbmraw device
 * — into its pixel dimensions and packed 1bpp row data.
 */
export function parsePbmRaw(pbm: Buffer): {
    width: number;
    height: number;
    data: Buffer;
    bytesConsumed: number;
} {
    if (pbm[0] !== 0x50 || pbm[1] !== 0x34) {
        // "P4"
        throw new Error(
            "Expected a raw PBM (P4) buffer from Ghostscript's pbmraw device",
        );
    }

    // Netpbm header: magic, then whitespace-separated width/height tokens
    // (comment lines starting with '#' may appear between tokens), followed
    // by exactly one whitespace byte before the binary pixel data.
    let offset = 2;
    const dims: number[] = [];
    while (dims.length < 2) {
        while (
            offset < pbm.length &&
            /\s/.test(String.fromCharCode(pbm[offset]!))
        )
            offset++;
        if (pbm[offset] === 0x23) {
            while (offset < pbm.length && pbm[offset] !== 0x0a) offset++;
            continue;
        }
        const start = offset;
        while (
            offset < pbm.length &&
            !/\s/.test(String.fromCharCode(pbm[offset]!))
        )
            offset++;
        dims.push(parseInt(pbm.toString("ascii", start, offset), 10));
    }
    offset++; // the single whitespace byte separating header from pixel data

    const [width, height] = dims as [number, number];
    const bytesPerRow = Math.ceil(width / 8);
    const bytesConsumed = offset + bytesPerRow * height;
    const data = pbm.subarray(offset, bytesConsumed);
    return { width, height, data, bytesConsumed };
}

/**
 * Splits a Ghostscript pbmraw stream into its individual per-page PBM
 * buffers. For a multi-page PDF, pbmraw emits one "P4\n<w> <h>\n<data>"
 * image per page, back-to-back with no separator — reading only the first
 * one (as parsePbmRaw/pbmRawToZplLabel alone would) silently drops every
 * page after it.
 */
export function splitPbmRawPages(pbm: Buffer): Buffer[] {
    const pages: Buffer[] = [];
    let offset = 0;
    while (offset < pbm.length) {
        const { bytesConsumed } = parsePbmRaw(pbm.subarray(offset));
        pages.push(pbm.subarray(offset, offset + bytesConsumed));
        offset += bytesConsumed;
    }
    return pages;
}

/**
 * One bitmap row of hex, compressed with ZPL's ASCII compression: a run of
 * the same hex digit becomes a count + the digit (G..Y = 1..19, g..z =
 * 20..400, letters add up), a row that ends in zeros ends with "," (fill
 * the rest with 0), an all-zero row is just ",". (":" — repeat the previous
 * row — is handled by the caller.)
 */
export function zplCompressRow(hex: string): string {
    let out = "";
    let i = 0;
    while (i < hex.length) {
        const c = hex[i]!;
        let n = 1;
        while (i + n < hex.length && hex[i + n] === c) n++;
        if (c === "0" && i + n === hex.length) return out + ",";
        let count = "";
        let rest = n;
        while (rest >= 20) {
            const k = Math.min(400, Math.floor(rest / 20) * 20);
            count += String.fromCharCode(0x67 + k / 20 - 1); // g = 20
            rest -= k;
        }
        if (rest > 0) count += String.fromCharCode(0x47 + rest - 1); // G = 1
        out += (n > 1 ? count : "") + c;
        i += n;
    }
    return out;
}

/**
 * Wraps a raw PBM (P4) buffer into a complete Zebra ZPL label job: a ^GFA
 * graphic field holding the whole bitmap, inside a minimal ^XA...^XZ label
 * sized to the bitmap via ^PW/^LL. Pure/sync so it's directly testable
 * against a hand-built PBM buffer, same as applyDuplexToBuffer above.
 */
// compress: ZPL ASCII compression of the image — needed by the Zebra ZD230 (it
// drops a ~208 kB plain prep label), off for the QR stickers, which go to a
// Godex in ZPL emulation that may not decode it.
export function pbmRawToZplLabel(pbm: Buffer, compress = false): Buffer {
    const { width, height, data } = parsePbmRaw(pbm);
    const bytesPerRow = Math.ceil(width / 8);
    const totalBytes = bytesPerRow * height;

    // ZPL ASCII compression, one line per bitmap row. A full prep label is
    // ~208 kB as plain hex — the Zebra ZD230 silently drops a job that big,
    // compressed it's ~30 kB and prints on every ZPL II printer.
    const rows: string[] = [];
    let previous = "";
    for (let y = 0; y < height; y++) {
        const row = data
            .subarray(y * bytesPerRow, (y + 1) * bytesPerRow)
            .toString("hex")
            .toUpperCase();
        rows.push(
            !compress
                ? row
                : y > 0 && row === previous
                  ? ":"
                  : zplCompressRow(row),
        );
        previous = row;
    }

    return Buffer.from(
        [
            "^XA",
            `^PW${width}`,
            `^LL${height}`,
            "^FO0,0",
            `^GFA,${totalBytes},${totalBytes},${bytesPerRow},${rows.join(compress ? "\n" : "")}`,
            "^FS",
            "^XZ",
            "",
        ].join("\n"),
        "ascii",
    );
}

/**
 * Renders a PDF to a complete Zebra ZPL label job: rasterizes it via
 * Ghostscript's pbmraw device at `dpi`, then wraps the bitmap via
 * pbmRawToZplLabel. The returned buffer is plain ASCII — send it straight
 * to the printer's raw TCP port, no PJL/PCL wrapping involved.
 */
export async function renderPdfToZplBuffer(
    pdfPath: string,
    dpi: number,
    compress = false,
): Promise<Buffer> {
    const pbm = await gs([
        "-dBATCH",
        "-dNOPAUSE",
        "-dQUIET",
        "-sDEVICE=pbmraw",
        `-r${dpi}`,
        "-sOutputFile=-",
        pdfPath,
    ]);

    // One ^XA...^XZ label per PDF page (see splitPbmRawPages) — a
    // multi-page prep label (one page per door/box) must print every page,
    // not just the first.
    const pages = splitPbmRawPages(pbm);
    return Buffer.concat(pages.map((page) => pbmRawToZplLabel(page, compress)));
}

/**
 * Ghostscript arguments for rendering a PDF for the documents printer.
 * fitToPaper: false for things that must keep their own size (a QR sticker
 * on the documents printer would otherwise fill a whole A4).
 */
export function documentsPrinterGsArgs(
    pdfPath: string,
    fitToPaper = true,
): string[] {
    const args = [
        "-dBATCH",
        "-dNOPAUSE",
        "-dQUIET",
        `-sDEVICE=${DOCUMENTS_PRINTER_DEVICE}`,
        `-r${DOCUMENTS_PRINTER_DPI}`, // resolution — lower = faster render, same print quality for text/graphics
        "-sOutputFile=-", // stream to stdout instead of writing a file
    ];
    if (fitToPaper && DOCUMENTS_PRINTER_PAPER) {
        // Every page on this paper, rotated/scaled to fit (Ghostscript turns
        // a landscape page to portrait rather than shrinking it).
        args.push(
            `-sPAPERSIZE=${DOCUMENTS_PRINTER_PAPER}`,
            "-dFIXEDMEDIA",
            "-dPDFFitPage",
        );
    }

    // For PostScript output, duplex is embedded as a gs argument rather
    // than a byte header — the other devices (pxlmono, pxlcolor, ljet4)
    // get their duplex instructions prepended to the rendered bytes later
    // in applyDuplexToBuffer.
    if (
        DOCUMENTS_PRINTER_DUPLEX &&
        DOCUMENTS_PRINTER_DEVICE.toLowerCase() === "ps2write"
    ) {
        args.push("-dDuplex=true");
        args.push(
            DOCUMENTS_PRINTER_BINDING === "SHORTEDGE"
                ? "-dTumble=true"
                : "-dTumble=false",
        );
    }

    args.push(pdfPath);
    return args;
}

/** Renders a PDF into the documents printer's native language via Ghostscript. */
export async function renderPdfForPrinter(
    pdfPath: string,
    { fitToPaper = true }: { fitToPaper?: boolean } = {},
): Promise<Buffer> {
    return gs(documentsPrinterGsArgs(pdfPath, fitToPaper), 120_000, 200);
}

function sendToDocumentsPrinter(data: Buffer): Promise<void> {
    return sendRaw(DOCUMENTS_PRINTER_HOST, DOCUMENTS_PRINTER_PORT, data, {
        name: "Documents printer",
        timeoutMs: 30_000,
    });
}

// ─── IPP printing (documents printer) ───────────────────────────────────────
//
// "ipp" (default): the PDF itself goes to the printer over IPP — no
// Ghostscript rendering; duplex, paper and fit-to-page are IPP job
// attributes, and the printer answers whether it took the job. "raw": the
// old way — Ghostscript renders PCL-XL, sent blind to port 9100 (the
// office bizhub stopped printing raw port-9100 jobs).
export const DOCUMENTS_PRINTER_PROTOCOL = (
    process.env.DOCUMENTS_PRINTER_PROTOCOL || "ipp"
).toLowerCase();
const DOCUMENTS_PRINTER_IPP_PATH =
    process.env.DOCUMENTS_PRINTER_IPP_PATH || "/ipp/print";
// IPP "media" names for DOCUMENTS_PRINTER_PAPER.
const IPP_MEDIA: Record<string, string> = {
    a4: "iso_a4_210x297mm",
    a3: "iso_a3_297x420mm",
    letter: "na_letter_8.5x11in",
};

function ippAttr(tag: number, name: string, value: Buffer | string): Buffer {
    const n = Buffer.from(name, "utf8");
    const v = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
    const b = Buffer.alloc(5 + n.length + v.length);
    b[0] = tag;
    b.writeUInt16BE(n.length, 1);
    n.copy(b, 3);
    b.writeUInt16BE(v.length, 3 + n.length);
    v.copy(b, 5 + n.length);
    return b;
}

/**
 * An IPP 1.1 Print-Job request for one PDF: printer-uri, user and job name,
 * document-format application/pdf, then the job attributes — sides (duplex
 * per DOCUMENTS_PRINTER_DUPLEX/BINDING), copies, and, when fitToPaper, media
 * (DOCUMENTS_PRINTER_PAPER) + print-scaling=fit, otherwise print-scaling=none.
 */
export function buildIppPrintJob(
    printerUri: string,
    pdf: Buffer,
    {
        jobName,
        fitToPaper = true,
        copies = 1,
    }: { jobName: string; fitToPaper?: boolean; copies?: number },
): Buffer {
    const int32 = (n: number) => {
        const b = Buffer.alloc(4);
        b.writeInt32BE(n);
        return b;
    };
    const sides = !DOCUMENTS_PRINTER_DUPLEX
        ? "one-sided"
        : DOCUMENTS_PRINTER_BINDING === "SHORTEDGE"
          ? "two-sided-short-edge"
          : "two-sided-long-edge";
    const media =
        fitToPaper && DOCUMENTS_PRINTER_PAPER
            ? IPP_MEDIA[DOCUMENTS_PRINTER_PAPER.toLowerCase()]
            : undefined;
    return Buffer.concat([
        Buffer.from([0x01, 0x01, 0x00, 0x02, 0x00, 0x00, 0x00, 0x01]), // IPP 1.1, Print-Job, request-id 1
        Buffer.from([0x01]), // operation attributes
        ippAttr(0x47, "attributes-charset", "utf-8"),
        ippAttr(0x48, "attributes-natural-language", "en"),
        ippAttr(0x45, "printer-uri", printerUri),
        ippAttr(0x42, "requesting-user-name", "paperless"),
        ippAttr(0x42, "job-name", jobName.slice(0, 200)),
        ippAttr(0x49, "document-format", "application/pdf"),
        Buffer.from([0x02]), // job attributes
        ippAttr(0x44, "sides", sides),
        ippAttr(0x21, "copies", int32(Math.max(1, copies))),
        ...(media ? [ippAttr(0x44, "media", media)] : []),
        ippAttr(0x44, "print-scaling", fitToPaper ? "fit" : "none"),
        Buffer.from([0x03]), // end of attributes
        pdf,
    ]);
}

/** Sends a PDF to the documents printer over IPP; resolves with the job id. */
async function ippPrintPdf(
    pdf: Buffer,
    options: { jobName: string; fitToPaper?: boolean; copies?: number },
): Promise<number | null> {
    const http = await import("http");
    const port = Number(process.env.DOCUMENTS_PRINTER_IPP_PORT || 631);
    const body = buildIppPrintJob(
        `ipp://${DOCUMENTS_PRINTER_HOST}:${port}${DOCUMENTS_PRINTER_IPP_PATH}`,
        pdf,
        options,
    );
    const res: Buffer = await new Promise((resolve, reject) => {
        const req = http.request(
            {
                host: DOCUMENTS_PRINTER_HOST,
                port,
                path: DOCUMENTS_PRINTER_IPP_PATH,
                method: "POST",
                headers: {
                    "Content-Type": "application/ipp",
                    "Content-Length": body.length,
                },
                timeout: 60_000,
            },
            (r) => {
                const chunks: Buffer[] = [];
                r.on("data", (c: Buffer) => chunks.push(c));
                r.on("end", () =>
                    r.statusCode === 200
                        ? resolve(Buffer.concat(chunks))
                        : reject(new Error(`IPP HTTP ${r.statusCode}`)),
                );
            },
        );
        req.on("error", reject);
        req.on("timeout", () =>
            req.destroy(new Error("Documents printer (IPP) timed out")),
        );
        req.end(body);
    });
    // 0x0000-0x00FF = success (0x0001/0x0002: some attribute ignored or substituted).
    const status = res.length >= 4 ? res.readUInt16BE(2) : 0xffff;
    if (status > 0x00ff)
        throw new Error(
            `printer refused the job (IPP status 0x${status.toString(16).padStart(4, "0")})`,
        );
    const at = res.indexOf(
        Buffer.from([0x21, 0x00, 0x06, ...Buffer.from("job-id")]),
    );
    return at >= 0 ? res.readInt32BE(at + 11) : null;
}

/**
 * Prints one PDF on the documents printer — over IPP (default) or, with
 * DOCUMENTS_PRINTER_PROTOCOL=raw, rendered by Ghostscript and sent to port
 * 9100. fitToPaper: put every page on DOCUMENTS_PRINTER_PAPER, scaled to fit
 * (documentation); false keeps the page's own size (a QR sticker).
 */
export async function printDocumentPdf(
    pdfPath: string,
    {
        fitToPaper = true,
        copies = 1,
    }: { fitToPaper?: boolean; copies?: number } = {},
): Promise<void> {
    if (DOCUMENTS_PRINTER_PROTOCOL === "ipp") {
        const jobId = await ippPrintPdf(fs.readFileSync(pdfPath), {
            jobName: path.basename(pdfPath),
            fitToPaper,
            copies,
        });
        console.log(
            `[PRINT] IPP job ${jobId ?? "?"} accepted: ${path.basename(pdfPath)}`,
        );
        return;
    }
    const rendered = applyDuplexToBuffer(
        await renderPdfForPrinter(pdfPath, { fitToPaper }),
        DOCUMENTS_PRINTER_DEVICE,
        DOCUMENTS_PRINTER_DUPLEX,
        DOCUMENTS_PRINTER_BINDING,
    );
    for (let i = 0; i < Math.max(1, copies); i++)
        await sendToDocumentsPrinter(rendered);
}

/**
 * Renders an in-memory PDF buffer and sends it to the prep label Godex
 * printer (PREP_LABEL_PRINTER_HOST). Used for the prep label (project number
 * barcode, employee name, etc.) which is a different physical printer from the
 * A4 documents printer.
 *
 * The buffer is written to a temp file so Ghostscript can read it (gs only
 * accepts file paths, not stdin). The temp file is cleaned up afterward
 * regardless of success or failure.
 *
 * Returns true if the label was sent to the printer, false if
 * PREP_LABEL_PRINTER_HOST is not configured OR printing is disabled via
 * the live switch (see printSettingsService) — callers can then decide
 * whether to fall back to returning the PDF to the mobile app instead.
 */
export async function printPrepLabelBuffer(
    pdfBuffer: Buffer,
): Promise<boolean> {
    if (!PREP_LABEL_PRINTER_HOST || !isPrintingEnabled()) {
        return false;
    }

    const tmpPath = path.join(
        os.tmpdir(),
        `prep_label_${crypto.randomBytes(8).toString("hex")}.pdf`,
    );

    try {
        fs.writeFileSync(tmpPath, pdfBuffer);

        const rendered =
            PREP_LABEL_PRINTER_DEVICE.toLowerCase() === "zpl"
                ? await renderPdfToZplBuffer(
                      tmpPath,
                      PREP_LABEL_PRINTER_DPI,
                      true,
                  )
                : await gs([
                      "-dBATCH",
                      "-dNOPAUSE",
                      "-dQUIET",
                      `-sDEVICE=${PREP_LABEL_PRINTER_DEVICE}`,
                      `-r${PREP_LABEL_PRINTER_DPI}`,
                      "-sOutputFile=-",
                      tmpPath,
                  ]);

        await sendRaw(
            PREP_LABEL_PRINTER_HOST,
            PREP_LABEL_PRINTER_PORT,
            rendered,
            {
                name: "Prep label printer",
                timeoutMs: 15_000,
                closeDelayMs: PREP_LABEL_CLOSE_DELAY_MS,
            },
        );

        console.log(
            `[PREP] Sent prep label (${PREP_LABEL_PRINTER_DEVICE}) to ${PREP_LABEL_PRINTER_HOST}:${PREP_LABEL_PRINTER_PORT}`,
        );
        return true;
    } finally {
        fs.unlink(tmpPath, () => {});
    }
}

// ─── PNG → one-page PDF ─────────────────────────────────────────────────────
//
// QR stickers arrive as flat PNG files; wrapped in a one-page PDF they go
// through the same Ghostscript pipeline as documents.

/**
 * Wraps a PNG in a one-page PDF. Without `page` the page is the image's own
 * size at 96 DPI (how the stickers were exported); with it, the image is
 * scaled to fit that page — centered, aspect ratio kept, never cropped — so
 * a QR sticker prints on the SAME label stock as the barcode label that
 * triggered it (see PREP_LABEL_PAGE_WIDTH_PT/HEIGHT_PT), whatever
 * resolution the PNG was made at.
 */
export async function buildPdfFromPng(
    png: Buffer,
    page?: { width: number; height: number },
): Promise<Buffer> {
    const doc = await PDFDocument.create();
    const image = await doc.embedPng(png);
    const w = (image.width * 72) / 96;
    const h = (image.height * 72) / 96;
    const pageW = page?.width ?? w;
    const pageH = page?.height ?? h;
    const scale = Math.min(pageW / w, pageH / h);
    doc.addPage([pageW, pageH]).drawImage(image, {
        x: (pageW - w * scale) / 2,
        y: (pageH - h * scale) / 2,
        width: w * scale,
        height: h * scale,
    });
    return Buffer.from(await doc.save());
}

/** buildPdfFromPng into a temp file (Ghostscript reads files); caller deletes it. */
async function pngFileToTempPdf(
    pngPath: string,
    page?: { width: number; height: number },
): Promise<string> {
    const tmpPath = path.join(
        os.tmpdir(),
        `qr-${crypto.randomBytes(8).toString("hex")}.pdf`,
    );
    await fs.promises.writeFile(
        tmpPath,
        await buildPdfFromPng(await fs.promises.readFile(pngPath), page),
    );
    return tmpPath;
}

/**
 * Prints a PNG file N times to the configured document printer.
 * Renders once via Ghostscript, then streams the same rendered bytes to
 * the printer `copies` times (no need to re-render per copy).
 */
export async function printPngFile(
    pngPath: string,
    copies: number,
): Promise<void> {
    const tmpPdfPath = await pngFileToTempPdf(pngPath);
    try {
        // QR stickers stay on the old raw path, untouched by the IPP switch.
        const rendered = await renderPdfForPrinter(tmpPdfPath, {
            fitToPaper: false,
        });
        for (let i = 0; i < copies; i++) {
            await sendToDocumentsPrinter(rendered);
        }
    } finally {
        fs.unlink(tmpPdfPath, () => {});
    }
}

/**
 * Renders a PNG (e.g. a QR sticker) as a complete ZPL label job — fitted to
 * pageWidthPt × pageHeightPt at `dpi` via Ghostscript's pbmraw device, then
 * wrapped into a ^GFA graphic field by renderPdfToZplBuffer/pbmRawToZplLabel
 * — for printing on a Zebra/ZPL-language label printer, same media as
 * whatever barcode label triggered it. Caller sends the returned buffer
 * (see labelPrintingService.sendToLabelPrinter); this only renders.
 */
export async function renderPngAsZplLabel(
    pngPath: string,
    pageWidthPt: number,
    pageHeightPt: number,
    dpi: number,
): Promise<Buffer> {
    const tmpPdfPath = await pngFileToTempPdf(pngPath, {
        width: pageWidthPt,
        height: pageHeightPt,
    });
    try {
        return await renderPdfToZplBuffer(tmpPdfPath, dpi);
    } finally {
        fs.unlink(tmpPdfPath, () => {});
    }
}

// ─── prep-station label PDF ─────────────────────────────────────────────────
//
// Label PDF for the external-items prep station, sized for the Godex
// EZ2250i label printer: 100 × 130 mm — the same stock the production
// labels use (EZPL ^W100 / ^Q130 in labelPrintingService.ts; at the
// printer's 203 dpi that maps to ≈796 × 1034 dots, matching the ≈794 ×
// 1033 dot canvas of the captured aktualniCMD .prn).
//
// The label carries the order/project number, position, who prepared it,
// a timestamp, the door counter (when the order has more than one), and a
// Code 39 ("3 of 9") barcode drawn with the BC 3of9 Light font when it's
// installed (embedded, so the printer needs no copy of it), otherwise as
// vector bars — see utils/code39Barcode.ts. Text uses Arial (embedded, so
// Czech names print correctly); without it, Helvetica with č/ř/… reduced
// to their base letters.

export interface PrepLabelLine {
    text: string;
    size: number;
    /** baseline, measured from the TOP of the label */
    y: number;
    bold?: boolean;
}

/** The text lines of one prep label page (door `cycle` of `totalDoors`). */
export function prepLabelLines(
    projectNumber: string,
    position: string,
    employeeName: string,
    salesOrder: string | null,
    cycle: number,
    totalDoors: number,
    printedAt: Date,
): PrepLabelLine[] {
    const dateStr = printedAt.toLocaleDateString("cs-CZ");
    const timeStr = printedAt.toLocaleTimeString("cs-CZ", {
        hour: "2-digit",
        minute: "2-digit",
    });
    const lines: PrepLabelLine[] = [
        { text: "ZAKÁZKA", size: 10, y: 22 },
        { text: projectNumber, size: 22, y: 46, bold: true },
    ];
    if (salesOrder) {
        lines.push(
            { text: "PRODEJNÍ OBJ.", size: 10, y: 76 },
            { text: salesOrder, size: 18, y: 98, bold: true },
        );
    }
    lines.push(
        { text: "POZICE", size: 10, y: salesOrder ? 122 : 76 },
        { text: position, size: 22, y: salesOrder ? 146 : 98, bold: true },
        { text: `Připravil: ${employeeName}`, size: 10, y: 264 },
        { text: `${dateStr} ${timeStr}`, size: 9, y: 279 },
    );
    if (totalDoors > 1) {
        lines.push(
            { text: "VRATA", size: 10, y: 295 },
            { text: `${cycle}/${totalDoors}`, size: 20, y: 318, bold: true },
        );
    }
    return lines;
}

/** Embeds a font file; null when there's none or it won't load. */
async function embedFontFile(
    doc: PDFDocument,
    file: string | null,
    subset: boolean,
): Promise<PDFFont | null> {
    if (!file) return null;
    try {
        return await doc.embedFont(await fs.promises.readFile(file), {
            subset,
        });
    } catch (err: any) {
        console.warn(`[PRINT] Font ${file} unusable (${err.message})`);
        return null;
    }
}

/**
 * The Code 39 block: the symbol centered across the printable width, with
 * a small human-readable line under the bars. Font path: `*DATA*` in the
 * barcode font, sized to fit. Vector path: bars from the Code 39 element
 * table. Nothing is drawn when there is nothing to encode.
 */
function drawPrepBarcode(
    page: PDFPage,
    value: string,
    readableFont: PDFFont,
    barcodeFont: PDFFont | null,
): void {
    const sanitized = sanitizeCode39(value);
    if (!sanitized) return;
    const W = PREP_LABEL_PAGE_WIDTH_PT;
    const H = PREP_LABEL_PAGE_HEIGHT_PT;
    const printableWidth = W - 24; // 12pt margins

    if (barcodeFont) {
        const text = `*${sanitized}*`;
        const size = Math.max(
            8,
            Math.min(
                72,
                printableWidth / barcodeFont.widthOfTextAtSize(text, 1),
            ),
        );
        const x = (W - barcodeFont.widthOfTextAtSize(text, size)) / 2;
        page.drawText(text, { x, y: H - 212, size, font: barcodeFont });
    } else {
        // The narrow element width is auto-sized so the WHOLE symbol fits —
        // Code 39 grows ~15 narrow units per character, so a fixed width
        // would clip longer numbers. 2.6pt caps short ones (≈8 dots at
        // 203 dpi, well above the 2-dot minimum printers resolve reliably).
        const narrowPt = Math.min(
            2.6,
            printableWidth / code39Geometry(sanitized, 1).totalWidth,
        );
        const { elementWidths, totalWidth } = code39Geometry(
            sanitized,
            narrowPt,
        );
        let x = (W - totalWidth) / 2;
        elementWidths.forEach((width, i) => {
            // even index = bar, odd = space
            if (i % 2 === 0)
                page.drawRectangle({
                    x,
                    y: H - 214,
                    width,
                    height: 46,
                    color: rgb(0, 0, 0),
                });
            x += width;
        });
    }

    const size = 11;
    const x = (W - readableFont.widthOfTextAtSize(sanitized, size)) / 2;
    page.drawText(sanitized, { x, y: H - 230, size, font: readableFont });
}

/**
 * Builds a 100 × 130 mm Godex label PDF identifying an order/position and
 * who prepared it, with a timestamp and a Code 39 barcode — one page per
 * door when totalCycles > 1, each labeled "cycle/totalCycles" so a batch of
 * physical boxes for the same order can be told apart.
 */
export async function buildPrepLabelPdf(
    projectNumber: string,
    position: string,
    employeeName: string,
    totalCycles: number = 1,
    salesOrder: string | null = null,
    productionOrderNumber: string | null = null,
    // Reprint: only these doors (1-based), stamped with the original print time.
    reprint: { cycles: number[]; printedAt: Date } | null = null,
): Promise<Buffer> {
    const printedAt = reprint?.printedAt ?? new Date();
    const totalDoors = Math.max(1, totalCycles);
    const cyclesToPrint =
        reprint?.cycles ?? Array.from({ length: totalDoors }, (_, i) => i + 1);

    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const regular =
        (await embedFontFile(
            doc,
            findFontFile(undefined, ["arial.ttf"]),
            true,
        )) ?? (await doc.embedFont(StandardFonts.Helvetica));
    const bold =
        (await embedFontFile(
            doc,
            findFontFile(undefined, ["arialbd.ttf"]),
            true,
        )) ?? (await doc.embedFont(StandardFonts.HelveticaBold));
    const barcodeFont = await embedFontFile(doc, findCode39FontFile(), false);
    const regularChars = new Set(regular.getCharacterSet());
    const boldChars = new Set(bold.getCharacterSet());

    // The production order number is what warehouse scanners read to
    // identify the physical job; the project number when Norms had none.
    const barcodeValue = productionOrderNumber || projectNumber;

    for (const cycle of cyclesToPrint) {
        const page = doc.addPage([
            PREP_LABEL_PAGE_WIDTH_PT,
            PREP_LABEL_PAGE_HEIGHT_PT,
        ]);
        for (const l of prepLabelLines(
            projectNumber,
            position,
            employeeName,
            salesOrder,
            cycle,
            totalDoors,
            printedAt,
        )) {
            page.drawText(
                toFontSafeText(l.text, l.bold ? boldChars : regularChars),
                {
                    x: 40,
                    y: PREP_LABEL_PAGE_HEIGHT_PT - l.y,
                    size: l.size,
                    font: l.bold ? bold : regular,
                },
            );
        }
        drawPrepBarcode(page, barcodeValue, regular, barcodeFont);
    }
    return Buffer.from(await doc.save());
}
