import { Response } from "express";
import { AuthRequest } from "../middleware/auth.middleware";
import { GeocodingService, GeocodingConfigurationError } from "../services/GeocodingService";
import { successResponse, errorResponse } from "../utils/response";

/**
 * GeocodingController — server-side proxy for Google Geocoding.
 *
 * Replaces the direct-to-Google REST call the Flutter app used to make with an
 * embedded API key. Requires a valid LACRA bearer token (route-level
 * authMiddleware) so an extracted key can no longer be used by third parties,
 * and is rate-limited per user (see geocodingLimiter).
 */
export class GeocodingController {
    private service = new GeocodingService();

    /** GET /api/geocoding/search?q=<text>&lang=<code> */
    async search(req: AuthRequest, res: Response) {
        const rawQuery = req.query.q ?? req.query.query ?? req.query.address;
        const query = typeof rawQuery === "string" ? rawQuery : "";

        if (!query.trim()) {
            return errorResponse(res, "A 'q' query parameter is required", [], 400);
        }

        try {
            const result = await this.service.geocode(query);
            return successResponse(
                res,
                {
                    // Mirrored from Google's own response shape so the mobile
                    // client's existing parsing (status / results /
                    // formatted_address / geometry.location) is unchanged.
                    status: result.status,
                    results: result.results,
                },
                result.results.length > 0 ? "Geocoding results" : "No matching places found",
            );
        } catch (error: any) {
            if (error instanceof GeocodingConfigurationError) {
                // Misconfiguration is a server problem, not a user problem —
                // say so plainly instead of pretending the place doesn't exist.
                return errorResponse(res, error.message, [], 503);
            }
            // Upstream (Google) failure or timeout. Do not leak the upstream
            // body; it can contain the query and key-adjacent detail.
            return errorResponse(
                res,
                "Geocoding service is temporarily unavailable. Please try again.",
                [],
                502,
            );
        }
    }

    /** GET /api/geocoding/health — cheap capability probe for the mobile app. */
    async health(_req: AuthRequest, res: Response) {
        return successResponse(res, {
            configured: this.service.isConfigured(),
        });
    }
}
