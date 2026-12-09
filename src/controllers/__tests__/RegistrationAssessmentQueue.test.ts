import "reflect-metadata";

/**
 * Automatic WhISP screening on BOTH registration routes — caller wiring.
 *
 * WHY THIS SUITE EXISTS
 * ---------------------
 * Production evidence of the blind spot this closes (read-only, Dec 2026):
 * 450 farms created since 20 Nov, all 450 with plots, ZERO with an assessment
 * job. Exactly ONE assessment_job row existed in the whole database — a manual
 * run that completed, which proves the WORKER was healthy. The queue was fine;
 * nothing on the two registration routes ever asked it to do anything.
 *
 * `POST /farmers/offline-sync` and both FarmController paths called
 * `enqueueAssessmentSafely`. `AuthController` had zero references, and
 * `FarmerController.create` had none either.
 *
 * So these tests assert the CALLERS, not the queue internals (those live in
 * AssessmentQueue.test.ts and PlotAssessmentPipeline.test.ts). If the enqueue
 * line is deleted, moved inside the transaction, made conditional on the wrong
 * thing, or limited to the first farm, THIS file fails.
 *
 * The enqueue helper is mocked to make the CONTRACT observable:
 *   1. called once per farm the submission created (never just the first),
 *   2. called AFTER commitTransaction() (the queue writes through its own
 *      connections and cannot see uncommitted rows),
 *   3. never reached when the transaction rolled back,
 *   4. a queue throw never fails the registration.
 */

const enqueueAssessmentSafely = jest.fn();

jest.mock("../../services/AssessmentQueueService", () => ({
    enqueueAssessmentSafely: (...args: any[]) => enqueueAssessmentSafely(...args),
    assessmentQueue: {},
    AssessmentQueueService: jest.fn(),
}));

jest.mock("../../services/EmailService", () => ({
    EmailService: jest.fn().mockImplementation(() => ({
        sendVerificationEmail: jest.fn(async () => ({ sent: true })),
    })),
}));

jest.mock("../../services/FarmGeometryHelper", () => ({
    validateAndAnnotateFarm: jest.fn(),
    assertGeometryNotBlocking: jest.fn(),
    attemptBowtieRepair: jest.fn(),
    resolveDeclaredAreaHa: jest.fn(() => 24.42),
}));

jest.mock("../../services/CommodityService", () => ({
    buildPlotsForFarm: jest.fn(),
    resolveCommodity: jest.fn(async (n: string) => ({ id: `c-${n}`, name: n })),
    deriveLegacyCropType: jest.fn(() => "Cocoa"),
    computeAreaWarning: jest.fn(() => null),
}));

jest.mock("../../services/FieldEventService", () => ({
    recordFarmCaptureFieldEvent: jest.fn(async () => undefined),
}));

jest.mock("../../services/GeoIdService", () => ({
    GeoIdService: {
        normaliseGeometry: jest.fn(() => null),
        buildFarmGeoJsonFeature: jest.fn(() => null),
        buildFarmGeoJsonFeatureCentroidOnly: jest.fn(() => null),
        buildFarmerGeoJsonFeatureCollection: jest.fn(() => ({ type: "FeatureCollection", features: [] })),
        buildFarmerGeoJsonFeatureCollectionCentroidOnly: jest.fn(() => ({ type: "FeatureCollection", features: [] })),
        encodeGeoJsonQr: jest.fn(async () => "qr"),
    },
    getGeoIdService: jest.fn(() => ({ mintGeoId: jest.fn(async () => ({ geoid: "X", uri: "u" })) })),
}));

jest.mock("../../utils/cloudUpload", () => ({
    uploadFilesToCloudinary: jest.fn(async () => []),
    uploadFileToCloudinary: jest.fn(async (f: any) => `https://cdn.example/${f?.fieldname ?? "photo"}.jpg`),
}));

// The data-source mock reads a registry off `global`, so it is resolved lazily
// on every call — the singletons grab repositories at import time, before any
// beforeEach has run.
jest.mock("../../data-source", () => {
    const { makeDataSourceMock } = require("./support/registrationRepos");
    return makeDataSourceMock();
});

import { AuthController } from "../AuthController";
import { FarmerController } from "../FarmerController";
import { UserRole } from "../../entities/User";
import { getRegistry, resetRegistry } from "./support/registrationRepos";

const SURVEYED_POLYGON = {
    type: "Polygon",
    coordinates: [[
        [-10.8000, 6.3000],
        [-10.7950, 6.3000],
        [-10.7950, 6.3040],
        [-10.8000, 6.3040],
        [-10.8000, 6.3000],
    ]],
};

const POINT_ONLY = { type: "Point", coordinates: [-10.8, 6.3] };

function makeRes() {
    const res: any = { statusCode: 200, body: undefined };
    res.status = jest.fn((c: number) => { res.statusCode = c; return res; });
    res.json = jest.fn((b: any) => { res.body = b; return res; });
    return res;
}

/** Indices of commit/enqueue markers, to prove ordering rather than presence. */
function order(): string[] {
    return getRegistry().log;
}

function enqueueCalls(): string[] {
    return enqueueAssessmentSafely.mock.calls.map(c => c[0]);
}

beforeEach(() => {
    resetRegistry();
    enqueueAssessmentSafely.mockReset();
    enqueueAssessmentSafely.mockImplementation(async (farmId: string) => {
        getRegistry().log.push(`enqueue:${farmId}`);
        return { queued: 1, reused: 0, boundaryReview: 0 };
    });

    const cs = require("../../services/CommodityService");
    cs.buildPlotsForFarm.mockImplementation(async (farm: any) => ({
        plots: [{
            name: farm.name,
            isDefault: true,
            isActive: true,
            boundary: null,
            areaHa: farm.totalAreaHa ?? null,
            farmId: farm.id,
            plotCommodities: [],
        }],
        totalSubareaHa: 0,
        totalSubplotAreaHa: 0,
        warning: null,
    }));

    const gh = require("../../services/FarmGeometryHelper");
    gh.validateAndAnnotateFarm.mockImplementation(async (farm: any) => {
        farm.geometryStatus = "Valid";
        return { status: "Valid", blockSubmission: false, needsReview: false, warnings: [], errors: [] };
    });
    gh.assertGeometryNotBlocking.mockReset();
});

// ════════════════════════════════════════════════════════════════════════════
// 1. LIVE MOBILE REGISTRATION — POST /auth/register-farmer
// ════════════════════════════════════════════════════════════════════════════
describe("register-farmer (live mobile) — queues screening for what it created", () => {
    function body(over: Record<string, any> = {}) {
        return {
            fullName: "Jusu Gondor",
            phone: "0770000001",
            county: "Bong",
            consent: true,
            farmName: "Gola Farm",
            crop: "Cocoa",
            boundaryJson: JSON.stringify(SURVEYED_POLYGON),
            areaHa: "24.42",
            ...over,
        };
    }

    function req(over: Record<string, any> = {}) {
        return {
            body: body(over),
            user: { id: "u-inspector", role: UserRole.INSPECTOR, name: "Inspector One" },
            files: undefined,
        } as any;
    }

    it("queues once for a single farm, AFTER the commit", async () => {
        const res = makeRes();
        await new AuthController().registerFarmer(req(), res);

        expect(res.statusCode).toBe(201);
        expect(enqueueAssessmentSafely).toHaveBeenCalledTimes(1);

        const [farmId, reason] = enqueueAssessmentSafely.mock.calls[0];
        expect(reason).toBe("farmer registered (mobile live)");
        expect(farmId).toBeTruthy();

        // ORDERING: the commit must come first. A queue write before commit
        // cannot see the plots (separate connections) and would silently queue
        // nothing — the exact blind spot this change closes.
        const events = order();
        expect(events[0]).toMatch(/^commit/);
        expect(events[1]).toMatch(/^enqueue/);
        expect(events).toHaveLength(2);
    });

    it("covers EVERY farm in a multi-farm submission, not just the first", async () => {
        const res = makeRes();
        await new AuthController().registerFarmer(
            req({
                farms: JSON.stringify([
                    { name: "Plot Farm A", location: SURVEYED_POLYGON, cropType: "Cocoa", totalAreaHa: "5" },
                    { name: "Plot Farm B", location: SURVEYED_POLYGON, cropType: "Coffee", totalAreaHa: "7" },
                    { name: "Plot Farm C", location: POINT_ONLY, cropType: "Rubber", totalAreaHa: "3" },
                ]),
                farmName: undefined,
            }),
            res,
        );

        expect(res.statusCode).toBe(201);
        expect(enqueueAssessmentSafely).toHaveBeenCalledTimes(3);

        const ids = enqueueCalls();
        // Every id must be distinct: one call per created farm.
        expect(new Set(ids).size).toBe(3);
        // ...and they must be the ids the response reports.
        expect(ids).toEqual(res.body.data.farmIds);

        // Each farm is queued after the single commit that persisted them all.
        expect(order().filter(e => e.startsWith("commit"))).toHaveLength(1);
        expect(order().filter(e => e.startsWith("enqueue"))).toHaveLength(3);
    });

    it("returns the per-farm queue summary so the client can see screening started", async () => {
        const res = makeRes();
        await new AuthController().registerFarmer(req(), res);

        const farmId = res.body.data.farmIds[0];
        expect(res.body.data.assessmentQueued[farmId]).toEqual({
            queued: 1, reused: 0, boundaryReview: 0,
        });
    });

    it("still saves the farm when the queue throws (field data is irreplaceable)", async () => {
        enqueueAssessmentSafely.mockImplementation(async () => {
            throw new Error("queue exploded");
        });

        const res = makeRes();
        await new AuthController().registerFarmer(req(), res);

        // A queue failure must never turn a successful registration into an
        // error: the client would retry the whole submission.
        expect(res.statusCode).toBe(201);
        expect(res.body.status).toBe(true);

        const farmId = res.body.data.farmIds[0];
        expect(res.body.data.assessmentQueued[farmId].error).toContain("could not be queued");

        // The farm row itself is durable.
        expect(getRegistry().tables.Farm.rows.length).toBeGreaterThan(0);
    });

    it("logs the farm id so a failed enqueue can be found and requeued", async () => {
        const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
        enqueueAssessmentSafely.mockImplementation(async () => {
            throw new Error("queue exploded");
        });

        const res = makeRes();
        await new AuthController().registerFarmer(req({ clientRecordId: "rec-77" }), res);

        const logged = spy.mock.calls.map(c => String(c[0])).join("\n");
        expect(logged).toContain("Live registration queued no assessment for farm");
        expect(logged).toContain(res.body.data.farmIds[0]);
        expect(logged).toContain("rec-77");
        spy.mockRestore();
    });

    it("does NOT queue when the transaction rolled back", async () => {
        const gh = require("../../services/FarmGeometryHelper");
        // A blocked boundary aborts the transaction before commit.
        gh.assertGeometryNotBlocking.mockImplementation(() => {
            const err: any = new Error("Boundary blocked");
            err.isGeometryValidationError = true;
            throw err;
        });

        const res = makeRes();
        await new AuthController().registerFarmer(req(), res);

        expect(res.statusCode).toBe(400);
        expect(enqueueAssessmentSafely).not.toHaveBeenCalled();
        expect(order()).toContain("rollback");
    });

    it("queues nothing extra when a duplicate clientRecordId short-circuits", async () => {
        const registry = getRegistry();
        const { createTable } = require("./support/registrationRepos");
        registry.tables.Farmer = createTable("Farmer");
        registry.tables.Farmer.rows.push({ id: "f-existing", clientRecordId: "rec-dup", farms: [] });

        const res = makeRes();
        await new AuthController().registerFarmer(req({ clientRecordId: "rec-dup" }), res);

        expect(res.statusCode).toBe(200);
        // A duplicate submission creates nothing, so there is nothing to screen.
        expect(enqueueAssessmentSafely).not.toHaveBeenCalled();
    });
});

// ════════════════════════════════════════════════════════════════════════════
// 2. ADMIN WEB REGISTRATION — POST /farmers
// ════════════════════════════════════════════════════════════════════════════
describe("POST /farmers (admin web) — queues screening for what it created", () => {
    function req(farms: any[], over: Record<string, any> = {}) {
        return {
            body: {
                firstName: "Martha",
                lastName: "Kollie",
                phoneNumber: "0770000002",
                consent: true,
                farms,
                ...over,
            },
            user: { id: "u-admin", role: UserRole.ADMIN, name: "Desk Admin" },
            files: undefined,
        } as any;
    }

    it("queues once per farm, AFTER the commit", async () => {
        const res = makeRes();
        await new FarmerController().create(
            req([{ name: "Farm One", location: SURVEYED_POLYGON, cropType: "Cocoa", totalAreaHa: "5" }]),
            res,
        );

        expect(res.statusCode).toBe(201);
        expect(enqueueAssessmentSafely).toHaveBeenCalledTimes(1);
        expect(enqueueAssessmentSafely.mock.calls[0][1]).toBe("farmer registered (admin web)");

        const events = order();
        expect(events[0]).toMatch(/^commit/);
        expect(events[1]).toMatch(/^enqueue/);
    });

    it("covers every farm in a multi-farm admin submission", async () => {
        const res = makeRes();
        await new FarmerController().create(
            req([
                { name: "Farm A", location: SURVEYED_POLYGON, cropType: "Cocoa", totalAreaHa: "4" },
                { name: "Farm B", location: SURVEYED_POLYGON, cropType: "Coffee", totalAreaHa: "6" },
                { name: "Farm C", location: SURVEYED_POLYGON, cropType: "Rubber", totalAreaHa: "8" },
            ]),
            res,
        );

        expect(res.statusCode).toBe(201);
        expect(enqueueAssessmentSafely).toHaveBeenCalledTimes(3);
        expect(new Set(enqueueCalls()).size).toBe(3);
        expect(Object.keys(res.body.data.assessmentQueued)).toHaveLength(3);
    });

    it("still saves the farmer when the queue throws", async () => {
        enqueueAssessmentSafely.mockImplementation(async () => {
            throw new Error("queue exploded");
        });

        const res = makeRes();
        await new FarmerController().create(
            req([{ name: "Farm One", location: SURVEYED_POLYGON, cropType: "Cocoa", totalAreaHa: "5" }]),
            res,
        );

        expect(res.statusCode).toBe(201);
        expect(res.body.status).toBe(true);
        // The farmer is durable regardless of the queue outcome. (At least one
        // row: the handler re-saves the farmer after minting its farmerId/QR.)
        expect(getRegistry().tables.Farmer.rows.length).toBeGreaterThanOrEqual(1);
        const summary = Object.values(res.body.data.assessmentQueued)[0] as any;
        expect(summary.error).toContain("could not be queued");
    });

    it("does NOT queue when the transaction rolled back", async () => {
        const gh = require("../../services/FarmGeometryHelper");
        gh.assertGeometryNotBlocking.mockImplementation(() => {
            const err: any = new Error("Boundary blocked");
            err.isGeometryValidationError = true;
            throw err;
        });

        const res = makeRes();
        await new FarmerController().create(
            req([{ name: "Farm One", location: SURVEYED_POLYGON, cropType: "Cocoa", totalAreaHa: "5" }]),
            res,
        );

        expect(res.statusCode).toBe(400);
        expect(enqueueAssessmentSafely).not.toHaveBeenCalled();
        expect(order()).toContain("rollback");
    });
});
