import { Request, Response, NextFunction } from "express";
import { errorResponse } from "../utils/response";

/**
 * Global error handler.
 *
 * Previously this returned HTTP 500 for EVERY error, including body-parser's
 * own client errors. That made a request that was simply too large come back
 * as "500 Internal Server Error / request entity too large", which reads like a
 * server fault and hides the real cause. On the mobile side this was compounded
 * by the client discarding the status code entirely, so an oversized payload
 * was indistinguishable from a network failure.
 *
 * Rules now:
 *   - honour an explicit err.status / err.statusCode when it is a 4xx
 *   - map body-parser's known error types to their correct codes
 *   - keep 500 for genuine unexpected failures
 */
export const errorHandler = (err: any, req: Request, res: Response, next: NextFunction) => {
    console.error("Global Error:", err);

    const message = typeof err?.message === "string" && err.message ? err.message : "Unknown error";

    // multer (POST /farmers, PATCH /farmers/:id — multipart photo uploads)
    // reports its own cap as a MulterError with a `code` but NO status, so it
    // used to fall through to 500. This is the path that actually produces an
    // oversized failure in the field (photos, not the JSON body).
    // See upload.middleware.ts: limits.fileSize = 15 MB per file.
    if (err?.name === "MulterError") {
        switch (err.code) {
            case "LIMIT_FILE_SIZE":
                return errorResponse(
                    res,
                    "Photo or document too large",
                    ["A single file exceeds the 15MB per-file limit. Compress the image and retry."],
                    413,
                );
            case "LIMIT_FILE_COUNT":
                return errorResponse(res, "Too many files", [message], 413);
            case "LIMIT_UNEXPECTED_FILE":
                return errorResponse(res, "Unexpected file field", [message], 400);
            default:
                return errorResponse(res, "Upload rejected", [message], 400);
        }
    }

    // body-parser sets `type` for its typed errors and `status`/`statusCode`.
    // See https://github.com/expressjs/body-parser#errors
    switch (err?.type) {
        case "entity.too.large":
            return errorResponse(
                res,
                "Request body too large",
                [`Payload exceeds the limit for this route (${message}).`],
                413,
            );
        case "entity.parse.failed":
            return errorResponse(res, "Malformed JSON body", [message], 400);
        case "encoding.unsupported":
        case "charset.unsupported":
            return errorResponse(res, "Unsupported request encoding", [message], 415);
        default:
            break;
    }

    // A 4xx that a middleware/library attached deliberately. Never downgrade it
    // to 500 — the client needs the real class of failure.
    const explicit = Number(err?.status ?? err?.statusCode);
    if (Number.isInteger(explicit) && explicit >= 400 && explicit <= 599) {
        return errorResponse(res, message, [message], explicit);
    }

    return errorResponse(res, "Internal Server Error", [message], 500);
};
