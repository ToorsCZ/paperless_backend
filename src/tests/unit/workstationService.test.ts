jest.mock("../../config/database");
jest.mock("../../services/labelPrintingService", () => ({
    handleLabelPrinting: jest.fn().mockResolvedValue(undefined),
    normalizeWorkplace: jest.fn((name: string) =>
        (name || "")
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-zA-Z0-9]/g, "")
            .toLowerCase(),
    ),
}));
jest.mock("../../index", () => ({
    io: { emit: jest.fn() },
}));
jest.mock("axios");

import {
    pollWorkstations,
    handleOrderUpdate,
    importDocument,
    searchPbom,
    resolveScan,
    printOrderDocuments,
    OrderUpdate,
} from "../../services/workstationService";
import { getDb, getNormsDb } from "../../config/database";
import { handleLabelPrinting } from "../../services/labelPrintingService";
import axios from "axios";

function thenable<T>(value: T) {
    return { then: (resolve: (v: T) => void) => resolve(value) };
}

const mockOrder = {
    _id: "ord1",
    position: "01",
    productOrder: "PO-001",
    projectNumber: "PN-001",
    salesOrder: "SO-001",
    schedule: "SCH-001",
    type: "production",
    createdAt: "2026-01-01",
    customer: "Customer A",
    customerDesc: "Description",
    filename: "doc.pdf",
    maxCycle: 4,
    productDesc: "Product",
    quantity: 10,
    updatedAt: "2026-01-02",
    workplace: "Hardware",
};

const mockUpdate: OrderUpdate = {
    order: mockOrder,
    cycleIndex: 1,
    totalCycles: 4,
    _id: "update1",
    datetime: "2026-01-03T12:00:00Z",
    action: "STARTED",
};

describe("Workstation Service", () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe("pollWorkstations", () => {
        it("should update existing workstations and insert new ones", async () => {
            const axiosResponse = {
                data: [
                    { workstation: "WS1", order: { _id: "ord1" } },
                    { workstation: "WS2", order: null },
                ],
            };
            (axios.get as jest.Mock).mockResolvedValue(axiosResponse);

            const db = Object.assign(jest.fn(), {
                fn: { now: jest.fn(() => "CURRENT_TIMESTAMP") },
            });

            db.mockReturnValue({
                where: () => ({
                    first: () => thenable({ id: 1, name: "WS1" }),
                    update: () => thenable(undefined),
                }),
                insert: () => thenable(undefined),
            });
            (getDb as jest.Mock).mockResolvedValue(db);

            await pollWorkstations();

            expect(db).toHaveBeenCalledWith("workstations");
        });

        it("should handle API errors gracefully", async () => {
            (axios.get as jest.Mock).mockRejectedValue(new Error("API Error"));

            await pollWorkstations();

            expect(axios.get).toHaveBeenCalled();
        });

        it("should emit workstations-updated event via socket.io", async () => {
            const axiosResponse = {
                data: [{ workstation: "WS1", order: null }],
            };
            (axios.get as jest.Mock).mockResolvedValue(axiosResponse);

            const db = Object.assign(jest.fn(), {
                fn: { now: jest.fn(() => "CURRENT_TIMESTAMP") },
            });
            db.mockReturnValue({
                where: () => ({ first: () => thenable(null) }),
                insert: () => thenable(undefined),
            });
            (getDb as jest.Mock).mockResolvedValue(db);

            await pollWorkstations();

            const { io } = require("../../index");
            expect(io.emit).toHaveBeenCalledWith(
                "workstations-updated",
                axiosResponse.data,
            );
        });
    });

    // order_cycle_state is checked (and upserted) on every handleOrderUpdate
    // call now — see the monotonic-cycle-tracking comment in the service.
    // This mock represents "no prior cycle recorded for this order", which
    // always takes the upsert path.
    function orderCycleStateTable() {
        return {
            where: () => ({ first: () => thenable(null) }),
            insert: () => ({
                onConflict: () => ({ merge: () => thenable(undefined) }),
            }),
        };
    }

    // "workstations" is queried two different ways on FINISHED: fetching
    // matches (by current_order_id / whereRaw on current_order_data), and
    // updating a specific row by id once a single match is resolved. This
    // dispatches on the shape of the .where() filter so both work; no
    // matches means the eager clear is skipped, which is fine for tests
    // that aren't specifically exercising that logic.
    function workstationsTable() {
        return {
            where: (cond: any) => {
                if (cond && "id" in cond) {
                    return { update: () => thenable(undefined) };
                }
                return thenable([]); // matchingById — no matches
            },
            whereRaw: () => thenable([]), // matchingByJson — no matches
        };
    }

    describe("handleOrderUpdate", () => {
        it("should log a STARTED action and trigger label printing", async () => {
            const db = jest.fn();
            db.mockImplementation((table: string) => {
                if (table === "workstation_log") {
                    return { insert: () => thenable(undefined) };
                }
                if (table === "order_cycle_state") {
                    return orderCycleStateTable();
                }
                if (table === "workstations") {
                    return workstationsTable();
                }
                if (table === "document_print_log") {
                    return {
                        where: () => ({ first: () => thenable(null) }),
                        insert: () => ({
                            onConflict: () => ({
                                ignore: () => thenable(undefined),
                            }),
                        }),
                    };
                }
                return {};
            });
            (getDb as jest.Mock).mockResolvedValue(db);

            await handleOrderUpdate(mockUpdate);

            expect(db).toHaveBeenCalledWith("workstation_log");
            expect(handleLabelPrinting).toHaveBeenCalledWith(mockUpdate);
        });

        it("should fetch and print documents on STARTED", async () => {
            (axios.get as jest.Mock).mockResolvedValue({ data: [] });
            const db = jest.fn();
            db.mockImplementation((table: string) => {
                if (table === "workstation_log") {
                    return { insert: () => thenable(undefined) };
                }
                if (table === "order_cycle_state") {
                    return orderCycleStateTable();
                }
                if (table === "workstations") {
                    return workstationsTable();
                }
                if (table === "document_print_log") {
                    return {
                        where: () => ({ first: () => thenable(null) }),
                        insert: () => ({
                            onConflict: () => ({
                                ignore: () => thenable(undefined),
                            }),
                        }),
                    };
                }
                return {};
            });
            (getDb as jest.Mock).mockResolvedValue(db);

            await handleOrderUpdate(mockUpdate);
            await new Promise(process.nextTick);

            expect(axios.get).toHaveBeenCalledWith(
                expect.stringContaining("/api/documents/fetch"),
                expect.objectContaining({
                    params: expect.objectContaining({
                        order_code: mockOrder.projectNumber,
                        position_code: mockOrder.position,
                    }),
                }),
            );
        });

        it("should clear workstation on FINISHED action", async () => {
            const finishedUpdate = {
                ...mockUpdate,
                action: "FINISHED" as const,
            };
            const db = jest.fn();
            db.mockImplementation((table: string) => {
                if (table === "workstation_log") {
                    return { insert: () => thenable(undefined) };
                }
                if (table === "order_cycle_state") {
                    return orderCycleStateTable();
                }
                if (table === "workstations") {
                    return workstationsTable();
                }
                return {};
            });
            (getDb as jest.Mock).mockResolvedValue(db);

            await handleOrderUpdate(finishedUpdate);

            expect(db).toHaveBeenCalledWith("workstations");
            expect(handleLabelPrinting).toHaveBeenCalledWith(finishedUpdate);
        });

        it("should propagate errors", async () => {
            (getDb as jest.Mock).mockRejectedValue(new Error("DB Error"));

            await expect(handleOrderUpdate(mockUpdate)).rejects.toThrow(
                "DB Error",
            );
        });

        it("should not fetch or print documents on FINISHED", async () => {
            const finishedUpdate = {
                ...mockUpdate,
                action: "FINISHED" as const,
            };
            const db = jest.fn();
            db.mockImplementation((table: string) => {
                if (table === "workstation_log") {
                    return { insert: () => thenable(undefined) };
                }
                if (table === "order_cycle_state") {
                    return orderCycleStateTable();
                }
                if (table === "workstations") {
                    return workstationsTable();
                }
                return {};
            });
            (getDb as jest.Mock).mockResolvedValue(db);

            await handleOrderUpdate(finishedUpdate);
            // Give fire-and-forget promises a chance to run
            await new Promise(process.nextTick);

            // No document fetches should happen on FINISHED
            expect(axios.get).not.toHaveBeenCalledWith(
                expect.stringContaining("/api/documents/fetch"),
                expect.anything(),
            );
        });
    });

    // cycle_timings is upserted on every handleOrderUpdate call (STARTED ->
    // started_at, FINISHED -> finished_at) — see recordCycleTiming. Unlike
    // the loosely-mocked db above (which silently swallows the db.fn.now()/
    // db.raw() calls other blocks make, caught by their own try/catch), this
    // group builds a full mock so the actual upsert args can be inspected.
    describe("cycle_timings (recordCycleTiming)", () => {
        function buildDb(capture: {
            table?: string;
            insertArgs?: any;
            mergeArgs?: any;
        }) {
            const db = Object.assign(jest.fn(), {
                fn: { now: jest.fn(() => "NOW()") },
                raw: jest.fn((sql: string) => ({ __raw: sql })),
            });
            db.mockImplementation((table: string) => {
                if (table === "workstation_log")
                    return { insert: () => thenable(undefined) };
                if (table === "order_cycle_state")
                    return orderCycleStateTable();
                if (table === "workstations") return workstationsTable();
                if (table === "document_print_log") {
                    return {
                        where: () => ({ first: () => thenable(null) }),
                        insert: () => ({
                            onConflict: () => ({
                                ignore: () => thenable(undefined),
                            }),
                        }),
                    };
                }
                if (table === "cycle_timings") {
                    capture.table = table;
                    return {
                        insert: (args: any) => {
                            capture.insertArgs = args;
                            return {
                                onConflict: (cols: string[]) => ({
                                    merge: (mergeArgs: any) => {
                                        capture.mergeArgs = mergeArgs;
                                        expect(cols).toEqual([
                                            "order_id",
                                            "cycle_index",
                                        ]);
                                        return thenable(undefined);
                                    },
                                }),
                            };
                        },
                    };
                }
                return {};
            });
            return db;
        }

        it("upserts started_at (not finished_at) on a STARTED event", async () => {
            const capture: any = {};
            (getDb as jest.Mock).mockResolvedValue(buildDb(capture));

            await handleOrderUpdate(mockUpdate); // action: STARTED

            expect(capture.table).toBe("cycle_timings");
            expect(capture.insertArgs).toMatchObject({
                order_id: mockOrder._id,
                cycle_index: mockUpdate.cycleIndex,
                total_cycles: mockUpdate.totalCycles,
                workplace: mockOrder.workplace,
                product_order: mockOrder.productOrder,
                project_number: mockOrder.projectNumber,
                position: mockOrder.position,
                sales_order: mockOrder.salesOrder,
                started_at: "NOW()",
            });
            expect(capture.insertArgs.finished_at).toBeUndefined();
            // The merge must COALESCE started_at (first-write-wins) rather
            // than overwrite it outright on a duplicate/retried STARTED.
            expect(capture.mergeArgs.started_at).toEqual({
                __raw: "COALESCE(cycle_timings.started_at, EXCLUDED.started_at)",
            });
        });

        it("upserts finished_at (not started_at) on a FINISHED event", async () => {
            const capture: any = {};
            (getDb as jest.Mock).mockResolvedValue(buildDb(capture));
            const finishedUpdate = {
                ...mockUpdate,
                action: "FINISHED" as const,
            };

            await handleOrderUpdate(finishedUpdate);

            expect(capture.insertArgs.finished_at).toBe("NOW()");
            expect(capture.insertArgs.started_at).toBeUndefined();
            expect(capture.mergeArgs.finished_at).toEqual({
                __raw: "COALESCE(cycle_timings.finished_at, EXCLUDED.finished_at)",
            });
        });

        it("does not let a cycle_timings failure break the rest of handleOrderUpdate", async () => {
            const db = jest.fn();
            db.mockImplementation((table: string) => {
                if (table === "workstation_log")
                    return { insert: () => thenable(undefined) };
                if (table === "order_cycle_state")
                    return orderCycleStateTable();
                if (table === "workstations") return workstationsTable();
                if (table === "cycle_timings") throw new Error("boom");
                return {};
            });
            (getDb as jest.Mock).mockResolvedValue(db);

            await handleOrderUpdate(mockUpdate);

            expect(handleLabelPrinting).toHaveBeenCalledWith(mockUpdate);
        });
    });

    describe("importDocument", () => {
        it("should fetch a document and create a local record", async () => {
            const mockHeadResponse = {
                headers: { "content-disposition": 'filename="test.pdf"' },
                data: { destroy: jest.fn() },
            };
            (axios.get as jest.Mock).mockResolvedValue(mockHeadResponse);

            const db = Object.assign(jest.fn(), {
                fn: { now: jest.fn(() => "CURRENT_TIMESTAMP") },
            });
            // Table-aware rather than positional: importDocument does a
            // find-or-create (see its comment) — first checks whether a
            // documents row already exists for this
            // project/position/documentType, and only inserts if not. This
            // exercises the "doesn't exist yet" (create) path.
            db.mockImplementation((table: string) => {
                if (table === "documents") {
                    return {
                        where: (cond: any) => {
                            if (cond && "id" in cond) {
                                return {
                                    first: () =>
                                        thenable({ id: 1, name: "test.pdf" }),
                                };
                            }
                            // initial find-check — nothing exists yet
                            return { first: () => thenable(null) };
                        },
                        insert: () => ({ returning: () => [1] }),
                    };
                }
                if (table === "revisions") {
                    return {
                        insert: () => thenable(undefined),
                        where: () => ({
                            orderBy: () => thenable([{ id: 1, version: 1 }]),
                        }),
                    };
                }
                return {};
            });
            (getDb as jest.Mock).mockResolvedValue(db);

            const result = await importDocument({
                projectNumber: "PN-001",
                position: "01",
                customer: "Customer A",
            });

            expect(result).toHaveProperty("id", 1);
            expect(result).toHaveProperty("name", "test.pdf");
            expect(result).toHaveProperty("revisions");
        });
    });

    describe("printOrderDocuments", () => {
        it("prints whatever doc_manager has even when the order was already printed, and marks it printed", async () => {
            (axios.get as jest.Mock).mockImplementation(
                (_url: string, opts: any) =>
                    Promise.resolve(
                        opts.params.document_type === 4
                            ? {
                                  status: 200,
                                  headers: {
                                      "content-disposition":
                                          'filename="decl.pdf"',
                                  },
                                  data: Buffer.from("%PDF"),
                              }
                            : {
                                  status: 404,
                                  headers: {},
                                  data: Buffer.alloc(0),
                              },
                    ),
            );
            const insert = jest.fn(() => ({
                onConflict: () => ({ ignore: () => Promise.resolve() }),
            }));
            const db = jest.fn((table: string) => {
                // Already printed — the manual print must not care.
                if (table === "document_print_log")
                    return {
                        where: () => ({ first: () => thenable({ id: 1 }) }),
                        insert,
                    };
                return {};
            });
            (getDb as jest.Mock).mockResolvedValue(db);

            expect(await printOrderDocuments("PN-001", "01")).toBe(1);
            await new Promise((r) => setImmediate(r)); // background print + log
            expect(insert).toHaveBeenCalledWith(
                expect.objectContaining({
                    project_number: "PN-001",
                    position: "01",
                }),
            );
        });

        it("returns 0 and prints nothing when doc_manager has no documents", async () => {
            (axios.get as jest.Mock).mockResolvedValue({
                status: 404,
                headers: {},
                data: Buffer.alloc(0),
            });
            const db = jest.fn();
            (getDb as jest.Mock).mockResolvedValue(db);

            expect(await printOrderDocuments("PN-001", "01")).toBe(0);
            expect(db).not.toHaveBeenCalled();
        });
    });

    describe("searchPbom", () => {
        it("should return matching results", async () => {
            (axios.get as jest.Mock).mockImplementation(
                (url: string, config: any) => {
                    if (url.includes("/positions")) {
                        return Promise.resolve({ data: ["01", "02"] });
                    }
                    if (url.includes("/orders")) {
                        return Promise.resolve({ data: ["12345", "67890"] });
                    }
                    if (url.includes("/api/documents/fetch")) {
                        // Only position "01" has a BOM (Hardware) — "02" has none.
                        const { position_code, document_type } = config.params;
                        const hasDoc =
                            position_code === "01" && document_type === 14;
                        return Promise.resolve({
                            status: hasDoc ? 200 : 404,
                            data: { destroy: jest.fn() },
                        });
                    }
                    return Promise.resolve({ data: [] });
                },
            );

            const results = await searchPbom("12345");

            expect(results.length).toBeGreaterThan(0);
            expect(results[0]).toHaveProperty("order_code", 12345);
            expect(results[0]).toHaveProperty("position_code", 1);
        });

        it("should return empty array when no matching order found", async () => {
            (axios.get as jest.Mock).mockResolvedValue({ data: ["67890"] });

            const results = await searchPbom("99999");

            expect(results).toEqual([]);
        });
    });

    describe("resolveScan", () => {
        // A chainable Knex-query-builder-shaped mock, resolving whatever
        // .first() is asked to return — matches resolveScan's
        // .whereRaw()/.where().select().first() usage.
        function chain(firstValue: any) {
            const c: any = {};
            c.whereRaw = jest.fn().mockReturnValue(c);
            c.where = jest.fn().mockReturnValue(c);
            c.select = jest.fn().mockReturnValue(c);
            c.first = jest.fn().mockResolvedValue(firstValue);
            return c;
        }

        it("resolves via the Norms reverse lookup when the code matches a production order number", async () => {
            const normsDb = jest.fn((table: string) => {
                if (table === "konfiguratory") return chain({ id_txtfile: 42 });
                if (table === "txtfiles")
                    return chain({ zakazka: "12345", pozice: "01" });
                return chain(undefined);
            });
            (getNormsDb as jest.Mock).mockResolvedValue(normsDb);
            (axios.get as jest.Mock).mockResolvedValue({
                status: 200,
                data: { destroy: jest.fn() },
            });

            const results = await resolveScan("PROD-999");

            expect(results).toEqual([
                { customer_code: 0, order_code: 12345, position_code: 1 },
            ]);
            // Never falls through to the doc_manager order-list search once
            // the Norms lookup already resolved it.
            expect(axios.get).not.toHaveBeenCalledWith(
                expect.stringContaining("/orders"),
                expect.anything(),
            );
        });

        it("falls back to the project/order-code search when the code isn't a known production order number", async () => {
            (getNormsDb as jest.Mock).mockResolvedValue(
                jest.fn(() => chain(undefined)),
            );
            (axios.get as jest.Mock).mockImplementation((url: string) => {
                if (url.includes("/positions"))
                    return Promise.resolve({ data: ["01"] });
                if (url.includes("/orders"))
                    return Promise.resolve({ data: ["12345"] });
                if (url.includes("/api/documents/fetch"))
                    return Promise.resolve({
                        status: 200,
                        data: { destroy: jest.fn() },
                    });
                return Promise.resolve({ data: [] });
            });

            const results = await resolveScan("12345");

            expect(results).toEqual([
                { customer_code: 0, order_code: 12345, position_code: 1 },
            ]);
        });

        it("returns an empty array when the code matches nothing anywhere", async () => {
            (getNormsDb as jest.Mock).mockResolvedValue(
                jest.fn(() => chain(undefined)),
            );
            (axios.get as jest.Mock).mockResolvedValue({ data: [] });

            const results = await resolveScan("NOTHING");

            expect(results).toEqual([]);
        });

        it("falls back to the search when the Norms database is unavailable", async () => {
            (getNormsDb as jest.Mock).mockRejectedValue(
                new Error("connection refused"),
            );
            (axios.get as jest.Mock).mockImplementation((url: string) => {
                if (url.includes("/positions"))
                    return Promise.resolve({ data: ["01"] });
                if (url.includes("/orders"))
                    return Promise.resolve({ data: ["12345"] });
                if (url.includes("/api/documents/fetch"))
                    return Promise.resolve({
                        status: 200,
                        data: { destroy: jest.fn() },
                    });
                return Promise.resolve({ data: [] });
            });

            const results = await resolveScan("12345");

            expect(results).toEqual([
                { customer_code: 0, order_code: 12345, position_code: 1 },
            ]);
        });
    });
});
