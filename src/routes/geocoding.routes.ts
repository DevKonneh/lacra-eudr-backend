import { Router } from "express";
import { GeocodingController } from "../controllers/GeocodingController";
import { AuthRequest, authMiddleware } from "../middleware/auth.middleware";
import { UserRole } from "../entities/User";
import { geocodingLimiter, geocodingIpLimiter } from "../middleware/rateLimit.middleware";

/**
 * Geocoding routes — server-side replacement for the app's embedded
 * Google Geocoding REST key (see GeocodingService for why).
 *
 * Auth is required (any signed-in LACRA user may place a location while
 * registering or editing a farm), and the per-user + per-IP limiters bound the
 * Google billing exposure.
 */
const router = Router();
const controller = new GeocodingController();

const anyAuthenticatedRole = [
    UserRole.ADMIN,
    UserRole.INSPECTOR,
    UserRole.BUYER,
    UserRole.EXPORTER,
];

router.get(
    "/health",
    authMiddleware(anyAuthenticatedRole),
    (req, res) => controller.health(req as AuthRequest, res),
);

router.get(
    "/search",
    authMiddleware(anyAuthenticatedRole),
    geocodingIpLimiter,
    geocodingLimiter,
    (req, res) => controller.search(req as AuthRequest, res),
);

export default router;
