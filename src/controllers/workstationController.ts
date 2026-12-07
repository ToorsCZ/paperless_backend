import { Request, Response } from "express";
import { getDb } from "../config/database";
import { fetchLockedKeys } from "../services/ptlPlanService";
import {
    handleOrderUpdate,
    OrderUpdate,
    importDocument,
    searchPbom,
    resolveScan,
    printOrderDocuments,
    listAvailablePbomTypes,
    parseWorkstationSequence,
    getInFlightCyclesForOrder,
    PbomSearchResult,
} from "../services/workstationService";
import { editedPdfDirForType } from "../config/documentTypes";
import {
    handleLabelPrinting,
    getTriggerForWorkplace,
} from "../services/labelPrintingService";
import path from "path";
import fs from "fs";
import axios from "axios";
import { Readable, pipeline } from "stream";

const DOC_MANAGER_URL = process.env.DOC_MANAGER_URL || "http://tocz-app4:5200";
const EDITED_PDF_PATH = process.env.EDITED_PDF_PATH || "";
const STORAGE_PATH = process.env.STORAGE_PATH || "./storage";

// ── helpers ─────────────────────────────────────────────────────────────────

function parseDocmgrRef(ref: string) {
    // docmgr://{order_code}/{position_code}/{docType}
    const m = ref.match(/^docmgr:\/\/([^/]+)\/([^/]+)\/(\d+)$/);
    if (!m) return null;
    return {
        orderCode: m[1] as string,
        positionCode: m[2] as string,
        docType: parseInt(m[3] as string, 10),
    };
}

async function resolveDocumentStream(
    documentId: number,
): Promise<{ stream: Readable; filename: string } | null> {
    const db = await getDb();
    const doc = await db("documents").where({ id: documentId }).first();
    if (!doc) return null;

    const latestRev = await db("revisions")
        .select("filename", "version")
        .where({ document_id: documentId })
        .orderBy("version", "desc")
        .first();
    if (!latestRev) return null;

    const ref = latestRev.filename;

    // docmgr:// reference → fetch from doc_manager
    const parsed = parseDocmgrRef(ref);
    if (parsed) {
        const url = `${DOC_MANAGER_URL}/api/documents/fetch`;
        const response = await axios.get(url, {
            params: {
                order_code: parsed.orderCode,
                position_code: parsed.positionCode,
                document_type: parsed.docType,
            },
            responseType: "stream",
            timeout: 30000,
        });
        return {
            stream: response.data,
            filename: `PBOM_Hardware_${parsed.orderCode}_${parsed.positionCode}.pdf`,
        };
    }

    // Legacy local file reference (imported before switch to docmgr://)
    const localPath = path.join(STORAGE_PATH, ref);
    if (fs.existsSync(localPath)) {
        return { stream: fs.createReadStream(localPath), filename: ref };
    }

    return null;
}

// ── exports ──────────────────────────────────────────────────────────────────

// Pulls the order id a workstation row is currently pointing at, whether
// it's in the dedicated current_order_id column or only embedded in the
// current_order_data JSON blob (see handleOrderUpdate's comment on why
// both can happen).
function extractOrderId(ws: {
    current_order_id: string | null;
    current_order_data: string | null;
}): string | null {
    if (ws.current_order_id) return ws.current_order_id;
    if (ws.current_order_data) {
        try {
            const parsed = JSON.parse(ws.current_order_data);
            if (parsed?._id) return parsed._id;
        } catch {
            // malformed JSON blob — nothing we can do
        }
    }
    return null;
}

export const getWorkstations = async (req: Request, res: Response) => {
    try {
        const db = await getDb();
        const workstations = await db("workstations").orderBy("name");

        // Group currently-occupied stations by the order they're pointing
        // at, so multiple stations concurrently working the same order
        // (batch orders) can be resolved together.
        const occupiedByOrderId = new Map<
            string,
            { ws: any; seq: number | null }[]
        >();
        for (const ws of workstations) {
            const orderId = extractOrderId(ws);
            if (!orderId) continue;
            const list = occupiedByOrderId.get(orderId) ?? [];
            list.push({ ws, seq: parseWorkstationSequence(ws.name) });
            occupiedByOrderId.set(orderId, list);
        }

        // Per-station cycle_index/total_cycles, keyed by workstations.id.
        // Filled precisely where possible (see below), falling back to
        // order_cycle_state's single order-wide value otherwise.
        const cycleByStationId = new Map<
            number,
            { cycle_index: number; total_cycles: number }
        >();

        // Fallback source: order_cycle_state holds one (monotonically
        // advancing — see handleOrderUpdate) cycle_index per order_id, used
        // whenever we can't confidently pair stations to exact cycles.
        const orderIds = Array.from(occupiedByOrderId.keys());
        const cycleStates = orderIds.length
            ? await db("order_cycle_state").whereIn("order_id", orderIds)
            : [];
        const cycleStateByOrderId = new Map(
            cycleStates.map((row: any) => [row.order_id, row]),
        );

        for (const [orderId, occupants] of occupiedByOrderId) {
            const fallback = cycleStateByOrderId.get(orderId);

            if (occupants.length === 1) {
                // Unambiguous — but still prefer the exact in-flight value
                // over the (monotonic-max) order_cycle_state one, since a
                // single occupant can legitimately be behind the order-wide
                // max if a newer cycle already started elsewhere and then
                // finished before this station's poll caught up.
                const inFlight = await getInFlightCyclesForOrder(orderId);
                const cycle =
                    inFlight.length === 1
                        ? inFlight[0]!
                        : fallback
                          ? {
                                cycleIndex: fallback.cycle_index,
                                totalCycles: fallback.total_cycles,
                            }
                          : { cycleIndex: 1, totalCycles: 1 };
                cycleByStationId.set(occupants[0]!.ws.id, {
                    cycle_index: cycle.cycleIndex,
                    total_cycles: cycle.totalCycles,
                });
                continue;
            }

            // Multiple stations concurrently on the same order. Pair them
            // up with the order's in-flight cycles by line position: the
            // station furthest along the line (highest WS_<n>) holds the
            // oldest in-flight cycle (closest to finishing); the one at the
            // front (lowest WS_<n>) holds the newest. This only works if
            // every occupant's name parses as WS_<n> AND the count matches
            // exactly — otherwise we can't trust the pairing, and fall back
            // to showing the same order-wide value on all of them (the old
            // behavior) rather than guess wrong.
            const inFlight = await getInFlightCyclesForOrder(orderId);
            const allParsed = occupants.every((o) => o.seq !== null);

            if (allParsed && inFlight.length === occupants.length) {
                const sortedOccupants = [...occupants].sort(
                    (a, b) => (a.seq as number) - (b.seq as number),
                );
                // inFlight is ascending (oldest/lowest first); reverse so
                // index 0 = newest, matching sortedOccupants[0] = front of line.
                const sortedCyclesDesc = [...inFlight].reverse();
                sortedOccupants.forEach((occupant, i) => {
                    const cycle = sortedCyclesDesc[i]!;
                    cycleByStationId.set(occupant.ws.id, {
                        cycle_index: cycle.cycleIndex,
                        total_cycles: cycle.totalCycles,
                    });
                });
            } else {
                console.log(
                    `[WORKSTATIONS] Can't precisely pair order ${orderId} across ${occupants.length} stations ` +
                        `(${occupants.map((o) => o.ws.name).join(", ")}) — ` +
                        (allParsed
                            ? `found ${inFlight.length} in-flight cycle(s), expected ${occupants.length}`
                            : `at least one station name doesn't parse as WS_<number>`) +
                        `; showing the order-wide cycle on all of them`,
                );
                const cycle_index = fallback ? fallback.cycle_index : 1;
                const total_cycles = fallback ? fallback.total_cycles : 1;
                for (const occupant of occupants) {
                    cycleByStationId.set(occupant.ws.id, {
                        cycle_index,
                        total_cycles,
                    });
                }
            }
        }

        const parsed = workstations.map((ws: any) => ({
            ws,
            order: ws.current_order_data
                ? JSON.parse(ws.current_order_data)
                : null,
        }));
        // The station's current order locked in Masterplan → the app warns.
        const lockedKeys = await fetchLockedKeys(
            parsed
                .filter((p: any) => p.order?.projectNumber && p.order?.position)
                .map((p: any) => ({
                    project_number: String(p.order.projectNumber),
                    position: String(p.order.position),
                })),
        );

        const result = parsed.map(({ ws, order }: any) => {
            const cycle = cycleByStationId.get(ws.id);
            return {
                ...ws,
                current_order_data: order,
                locked:
                    !!order &&
                    lockedKeys.has(`${order.projectNumber}::${order.position}`),
                // Stations with no current order (or that fell through
                // every lookup above) default to 1/1.
                cycle_index: cycle ? cycle.cycle_index : 1,
                total_cycles: cycle ? cycle.total_cycles : 1,
            };
        });

        res.json(result);
    } catch (error) {
        console.error("Error fetching workstations:", error);
        res.status(500).json({ error: "Internal server error" });
    }
};

/**
 * Lists the work-TYPE strings the completion kiosk can be pointed at — as
 * opposed to physical station names from the polling feed (e.g. "WS_5").
 * Restricted to Hardware/Motor: those are the only work-types that go
 * through the completion workflow (see completionService's
 * COMPLETION_KIOSK_WORKPLACES) — every other type would just be an option
 * that always shows an empty queue.
 */
export const listWorkplaces = async (req: Request, res: Response) => {
    try {
        const db = await getDb();
        const rows = await db("workstation_log")
            .distinct("workstation_name")
            .whereIn("workstation_name", ["Hardware", "Motor"])
            .orderBy("workstation_name");
        res.json(rows.map((r: any) => r.workstation_name));
    } catch (error) {
        console.error("Error listing workplaces:", error);
        res.status(500).json({ error: "Internal server error" });
    }
};

export const receiveOrderUpdate = async (req: Request, res: Response) => {
    const update = req.body as OrderUpdate;

    if (!update || !update.order || !update.action) {
        return res
            .status(400)
            .json({ error: "Invalid payload: order and action are required" });
    }

    if (!["STARTED", "FINISHED"].includes(update.action)) {
        return res
            .status(400)
            .json({ error: "Invalid action. Must be STARTED or FINISHED" });
    }

    try {
        await handleOrderUpdate(update);
        res.json({ status: "ok" });
    } catch (error) {
        console.error("Error processing order update:", error);
        res.status(500).json({ error: "Internal server error" });
    }
};

export const importPbom = async (req: Request, res: Response) => {
    const {
        projectNumber,
        position,
        customer,
        productOrder,
        productDesc,
        workplace,
        documentType,
    } = req.body;

    // customer isn't actually used inside importDocument (kept only for
    // callers like the search screen that have it handy from a PBOM search
    // result) — so it's optional here rather than required, since the prep
    // queue (see ptlPlanService.ts) has no customer field to send.
    if (!projectNumber || !position) {
        return res.status(400).json({
            error: "projectNumber and position are required",
        });
    }

    try {
        const doc = await importDocument({
            projectNumber,
            position,
            customer,
            productOrder,
            productDesc,
            workplace,
            documentType,
        });
        res.json(doc);
    } catch (error: any) {
        console.error("Error importing PBOM:", error);
        const message =
            error?.response?.data?.error ||
            error.message ||
            "Internal server error";
        res.status(500).json({ error: message });
    }
};

export const listPbomTypesHandler = async (req: Request, res: Response) => {
    const { order_code, position_code } = req.query;

    if (!order_code || !position_code) {
        return res.status(400).json({
            error: "order_code and position_code query parameters are required",
        });
    }

    try {
        const types = await listAvailablePbomTypes(
            String(order_code),
            String(position_code),
        );
        res.json(types);
    } catch (error) {
        console.error("Error listing PBOM types:", error);
        res.status(500).json({ error: "Internal server error" });
    }
};

// Annotates search-style results with lock status from Masterplan (same
// check as the prep queue — vyroba.tisk_zamcen 1 or 2 means the order is locked).
// The search/scan tabs still let users open the document (read-only access
// for inspection remains useful), but show the red lock indicator so
// workers know preparation is blocked before they navigate into it. Shared
// by searchPbomHandler and resolveScanHandler so both stay in sync.
async function annotateWithLockStatus(results: PbomSearchResult[]) {
    const lockedKeys = await fetchLockedKeys(
        results.map((r) => ({
            project_number: String(r.order_code),
            position: String(r.position_code),
        })),
    );
    return results.map((r) => ({
        ...r,
        locked: lockedKeys.has(`${r.order_code}::${r.position_code}`),
    }));
}

export const searchPbomHandler = async (req: Request, res: Response) => {
    const { order_code } = req.query;

    if (!order_code) {
        return res
            .status(400)
            .json({ error: "order_code query parameter is required" });
    }

    try {
        const results = await searchPbom(order_code as string);
        res.json(await annotateWithLockStatus(results));
    } catch (error) {
        console.error("Error searching PBOM:", error);
        res.status(500).json({ error: "Internal server error" });
    }
};

/**
 * The doors (cycles) of an order that have started at a workplace, each with
 * the order data logged with its latest start — what a label reprint is
 * replayed from — and how many label prints are logged for it.
 */
// The workplaces whose box labels the admin can reprint.
const REPRINT_WORKPLACES = ["Hardware", "Motor"];

async function startedDoors(
    salesOrder: string,
    position: string,
    workplace: string,
) {
    const db = await getDb();
    const starts = await db("workstation_log")
        .whereRaw("order_snapshot::json->>'salesOrder' = ?", [salesOrder])
        .andWhereRaw(
            "ltrim(order_snapshot::json->>'position', '0') = ltrim(?, '0')",
            [position],
        )
        .andWhere("workstation_name", workplace)
        .orderBy("id", "desc")
        .select("order_snapshot", "cycle_index", "total_cycles", "created_at");
    const byCycle = new Map<number, (typeof starts)[number]>();
    for (const s of starts)
        if (!byCycle.has(s.cycle_index)) byCycle.set(s.cycle_index, s);

    const doors = [];
    for (const cycle of [...byCycle.keys()].sort((a, b) => a - b)) {
        const s = byCycle.get(cycle)!;
        const order = JSON.parse(s.order_snapshot);
        const log = await db("label_print_log")
            .where({ order_id: order._id, cycle_index: cycle })
            .count("* as n")
            .max("printed_at as last")
            .first();
        doors.push({
            cycle,
            totalCycles: s.total_cycles as number,
            startedAt: s.created_at,
            printed: Number(log?.n ?? 0),
            lastPrintedAt: log?.last ?? null,
            order,
        });
    }
    return doors;
}

const publicDoor = ({
    order: _order,
    ...door
}: Awaited<ReturnType<typeof startedDoors>>[number]) => door;

/** Admin: which doors of an order started, and how many labels each printed. */
export const getOrderLabelStatus = async (req: Request, res: Response) => {
    const { salesOrder, position, workplace = "Hardware" } = req.query;
    if (typeof salesOrder !== "string" || typeof position !== "string") {
        return res
            .status(400)
            .json({ error: "salesOrder and position are required" });
    }
    if (!REPRINT_WORKPLACES.includes(String(workplace))) {
        return res.status(400).json({
            error: `workplace must be one of: ${REPRINT_WORKPLACES.join(", ")}`,
        });
    }
    try {
        const doors = await startedDoors(
            salesOrder.trim(),
            position.trim(),
            String(workplace),
        );
        res.json({ doors: doors.map(publicDoor) });
    } catch (error) {
        console.error("Error reading label status:", error);
        res.status(500).json({ error: "Internal server error" });
    }
};

/**
 * Admin: prints an order's box labels again, for doors that have already
 * started (P2L only signals a door once). Replayed from the order data
 * logged with that start, reading the CURRENT CSV:
 *  - default: labels already in label_print_log are skipped, so only the
 *    missing ones print (printer was out, the old door split);
 *  - force: every label of the chosen doors prints again (the CSV changed).
 * `cycles` limits it to those doors. Labels only — no QR sticker,
 * documentation or workstation state.
 */
export const reprintOrderLabels = async (req: Request, res: Response) => {
    const {
        salesOrder,
        position,
        workplace = "Hardware",
        force = false,
        cycles,
    } = req.body;
    if (!salesOrder || !position) {
        return res
            .status(400)
            .json({ error: "salesOrder and position are required" });
    }
    if (!REPRINT_WORKPLACES.includes(String(workplace))) {
        return res.status(400).json({
            error: `workplace must be one of: ${REPRINT_WORKPLACES.join(", ")}`,
        });
    }
    try {
        const all = await startedDoors(
            String(salesOrder).trim(),
            String(position).trim(),
            String(workplace),
        );
        const wanted =
            Array.isArray(cycles) && cycles.length
                ? new Set(cycles.map(Number))
                : null;
        const doors = wanted ? all.filter((d) => wanted.has(d.cycle)) : all;
        if (doors.length === 0) {
            return res.status(404).json({
                error: `No ${workplace} door of ${salesOrder}/${position} has started yet`,
            });
        }

        const results = [];
        for (const door of doors) {
            console.log(
                `[LABELS] Manual ${force ? "full " : ""}reprint of ${salesOrder}/${position} ${workplace} ` +
                    `door ${door.cycle}/${door.totalCycles}`,
            );
            await handleLabelPrinting(
                {
                    order: door.order,
                    cycleIndex: door.cycle,
                    totalCycles: door.totalCycles,
                    _id: `reprint:${door.order._id}:${door.cycle}`,
                    datetime: new Date().toISOString(),
                    action: getTriggerForWorkplace(
                        door.order.workplace,
                    ) as OrderUpdate["action"],
                },
                { qrSticker: false, force: !!force },
            );
            const db = await getDb();
            const after = await db("label_print_log")
                .where({ order_id: door.order._id, cycle_index: door.cycle })
                .count("* as n")
                .first();
            results.push({
                cycle: door.cycle,
                printed: Number(after?.n ?? 0) - door.printed,
            });
        }
        res.json({ results });
    } catch (error) {
        console.error("Error reprinting labels:", error);
        res.status(500).json({ error: "Internal server error" });
    }
};

/** Prints (or reprints) an order's doc_manager documentation — see printOrderDocuments. */
export const printOrderDocumentsHandler = async (
    req: Request,
    res: Response,
) => {
    const { projectNumber, position } = req.body;
    if (!projectNumber || !position) {
        return res
            .status(400)
            .json({ error: "projectNumber and position are required" });
    }
    try {
        const locked = await fetchLockedKeys([
            {
                project_number: String(projectNumber),
                position: String(position),
            },
        ]);
        if (locked.size > 0) {
            return res
                .status(409)
                .json({ error: "Order is locked for printing" });
        }
        const found = await printOrderDocuments(
            String(projectNumber),
            String(position),
        );
        res.json({ found });
    } catch (error) {
        console.error("Error printing order documents:", error);
        res.status(500).json({ error: "Internal server error" });
    }
};

export const resolveScanHandler = async (req: Request, res: Response) => {
    const { code } = req.query;

    if (!code) {
        return res
            .status(400)
            .json({ error: "code query parameter is required" });
    }

    try {
        const results = await resolveScan(code as string);
        res.json(await annotateWithLockStatus(results));
    } catch (error) {
        console.error("Error resolving scanned code:", error);
        res.status(500).json({ error: "Internal server error" });
    }
};

export const renderDocument = async (req: Request, res: Response) => {
    const { id } = req.params;

    try {
        const result = await resolveDocumentStream(Number(id));
        if (!result) {
            return res.status(404).json({ error: "Document not found" });
        }

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
            "Content-Disposition",
            `inline; filename="${result.filename}"`,
        );
        // pipeline, not pipe: a doc_manager/file stream erroring mid-transfer
        // would otherwise be an unhandled 'error' event — an uncaught
        // exception that index.ts turns into process.exit(1).
        pipeline(result.stream, res, (err) => {
            if (err)
                console.error(`Error streaming document ${id}:`, err.message);
        });
    } catch (error) {
        console.error("Error rendering document:", error);
        res.status(500).json({ error: "Internal server error" });
    }
};

async function saveEditedPdf(documentId: number, pdfBuffer: Buffer) {
    const db = await getDb();
    const doc = await db("documents").where({ id: documentId }).first();
    if (!doc) throw new Error("Document not found");

    const editCountResult = await db("revisions")
        .where({ document_id: documentId })
        .andWhereNot("filename", "like", "docmgr://%")
        .count("* as count")
        .first();
    const editRev = (Number(editCountResult?.count) || 0) + 1;

    const ext = path.extname(doc.name);
    let base = path.basename(doc.name, ext);
    const revMatch = base.match(/^(.*)_Rev(\d+)$/i);
    const sourceRev = revMatch ? parseInt(revMatch[2]!, 10) : 0;
    const revNumber = Math.max(editRev, sourceRev + 1);
    const newFilename = revMatch
        ? `${revMatch[1]}_Rev${revNumber}${ext}`
        : `${base}_Rev${revNumber}${ext}`;

    if (!fs.existsSync(STORAGE_PATH)) {
        fs.mkdirSync(STORAGE_PATH, { recursive: true });
    }
    const filePath = path.join(STORAGE_PATH, newFilename);
    fs.writeFileSync(filePath, pdfBuffer);
    console.log(`[save-edited-pdf] Saved to ${filePath}`);

    if (EDITED_PDF_PATH) {
        try {
            const networkPath = path.join(
                editedPdfDirForType(EDITED_PDF_PATH, doc.document_type),
                newFilename,
            );
            const networkDir = path.dirname(networkPath);
            if (!fs.existsSync(networkDir)) {
                fs.mkdirSync(networkDir, { recursive: true });
            }
            fs.copyFileSync(filePath, networkPath);
            console.log(
                `[save-edited-pdf] Copied to network share: ${networkPath}`,
            );
        } catch (err: any) {
            console.error(
                `[save-edited-pdf] Failed to copy to network share: ${err.message}`,
            );
        }
    }

    await db("revisions").insert({
        document_id: documentId,
        filename: newFilename,
        version: revNumber,
    });
    console.log(
        `[save-edited-pdf] Created revision ${revNumber} for document ${documentId}`,
    );

    return { filename: newFilename, revision: revNumber };
}

export const saveEdited = async (req: Request, res: Response) => {
    const { documentId, pdfBase64, filename: _filename } = req.body;
    if (!documentId || !pdfBase64) {
        return res
            .status(400)
            .json({ error: "documentId and pdfBase64 are required" });
    }

    try {
        const pdfBuffer = Buffer.from(pdfBase64, "base64");
        console.log(
            `[save-edited] Receiving PDF for document ${documentId} (${pdfBuffer.length} bytes)`,
        );
        const result = await saveEditedPdf(Number(documentId), pdfBuffer);
        res.json({ status: "ok", ...result });
    } catch (error: any) {
        console.error("Error saving edited document:", error);
        res.status(500).json({
            error: error.message || "Internal server error",
        });
    }
};
