jest.mock("../../config/database");

import {
    changedLocks,
    isLockedValue,
    unlockTime,
} from "../../services/masterplanLockService";

describe("changedLocks", () => {
    it("logs new positions and changed values only — including 0 vs empty", () => {
        const last = new Map<string, number | null>([
            ["605278::10", null],
            ["605278::20", 2],
            ["605278::30", 0],
        ]);
        const current = new Map<string, number | null>([
            ["605278::10", null], // unchanged
            ["605278::20", 0], // unlocked
            ["605278::30", null], // 0 → empty
            ["605278::50", 1], // first seen
        ]);
        expect(changedLocks(last, current)).toEqual([
            ["605278::20", 0],
            ["605278::30", null],
            ["605278::50", 1],
        ]);
    });

    it("1 (automatic) and 2 (by a user) are locked", () => {
        expect([0, 1, 2, null].map(isLockedValue)).toEqual([
            false,
            true,
            true,
            false,
        ]);
    });
});

describe("unlockTime", () => {
    const at = (h: number) =>
        new Date(`2026-11-10T${String(h).padStart(2, "0")}:00:00Z`);
    const row = (tisk_zamcen: number | null, h: number) => ({
        tisk_zamcen,
        locked: isLockedValue(tisk_zamcen),
        created_at: at(h),
    });

    it("never locked → undefined", () => {
        expect(unlockTime([row(null, 1), row(null, 2)])).toBeUndefined();
    });
    it("locked now → undefined", () => {
        expect(unlockTime([row(2, 1), row(0, 2), row(1, 3)])).toBeUndefined();
    });
    it("locked then unlocked → first unlocked row after the last lock", () => {
        expect(unlockTime([row(2, 1), row(0, 2), row(null, 3)])).toEqual(at(2));
        expect(
            unlockTime([row(2, 1), row(0, 2), row(1, 3), row(null, 4)]),
        ).toEqual(at(4));
    });
    it("0 before any logged lock → unlocked, time unknown", () => {
        expect(unlockTime([row(0, 1), row(null, 2)])).toBeNull();
    });
});
