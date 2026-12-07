import { Router } from "express";
import {
    getPrintingSetting,
    updatePrintingSetting,
} from "../controllers/settingsController";
import { adminPinAuth } from "../middleware/apiKeyAuth";

const router = Router();

router.get("/printing", getPrintingSetting);
// Switching every printer off is an admin action — X-Admin-Pin on top of the API key.
router.post("/printing", adminPinAuth, updatePrintingSetting);

export default router;
