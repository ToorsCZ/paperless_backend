import { Router } from "express";
import {
    getDocumentsOverview,
    getDocumentById,
} from "../controllers/filesController";

const router = Router();

router.get("/", getDocumentsOverview);
router.get("/:id", getDocumentById);

export default router;
