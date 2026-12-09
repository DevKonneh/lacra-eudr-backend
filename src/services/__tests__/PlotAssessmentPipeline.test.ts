import "reflect-metadata";

/**
 * End-to-end: a committed farm produces a PLOT-LEVEL WhISP verdict with no
 * staff action.
 *
 * WHY THIS SUITE EXISTS
 * ---------------------
 * The registration wiring tests (RegistrationAssessmentQueue.test.ts) prove the
 * handlers CALL the queue. That is necessary but not sufficient: the spec's
 * real acceptance sentence is "a background job produces a plot-level WhISP
 * result without staff clicking Assess".
 *
 * So this suite runs the REAL AssessmentQueueService, with a REAL dedupe index,
 * driven only by `enqueueAssessmentSafely(farmId)` — the same call the two
 * registration routes now make — and asserts:
 *
 *   - the job is created for the PLOT (not the farm),
 *   - `tick()` does the work (no Assess button is touched),
 *   - the verdict row carries THIS plotId and THIS geometryHash,
 *   - a retried enqueue of the same polygon creates no second job,
 *   - a corrected boundary queues a fresh job AND retires the old verdict.
 *
 * Contrast with the manual button: 104 of 161 production `risk_assessment` rows
 * are `whisp_live` with plotId NULL and geometryHash NULL — whole-farm scores
 * from "Assess", which never tell you WHICH parcel was cleared. The assertions
 * below are exactly the fields those rows lack.
 *
 * Hermetic: the data source is the in-memory table engine that honours the
 * UNIQUE index on `dedupeKey`; RiskService and WhispService are mocked so the
 * network is never touched, but the queue's eligibility/dedupe/supersede logic
 * is the real implementation.
 */

let tables: any;

jest.mock("../../data-source", () => {
    const { makeGetRepository } = require("./support/inMemoryRepos");
    return { AppDataSource: { getRepository: jest.fn(makeGetRepository()) } };
});

jest.mock("../RiskService", () => {
    const preparePlotGeometry = jest.fn();
    const persistPlotVerdict = jest.fn();
    return {
        RiskService: jest.fn().mockImplementation(() => ({ preparePlotGeometry, persistPlotVerdict })),
        __prepare: preparePlotGeometry,
        __persist: persistPlotVerdict,
    };
});

jest.mock("../WhispService", () => {
    const actual = jest.requireActual("../WhispService");
    const submitAndReturnToken = jest.fn(async () => ({
        completed: true,
        envelope: { code: "analysis_completed", data: { features: [{ properties: {} }] } },
        token: "whisp-token-e2e",
        deadline: Date.now() + 1_830_000,
    }));
    const mapCompletedEnvelope = jest.fn((_e: any, token?: string) => ({
        resultId: `analysis:${token}`,
        verified: true,
        provenance: "whisp_live",
        commodityOverlaps: [],
        annualEvents: [],
    }));
    return {
        ...actual,
        WhispService: jest.fn().mockImplementation(() => ({
            submitAndReturnToken,
            checkStatus: jest.fn(),
            mapCompletedEnvelope,
        })),
    };
});

import { createTables } from "./support/inMemoryRepos";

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

const CORRECTED_POLYGON = {
    type: "Polygon",
    coordinates: [[
        [-10.8000, 6.3000],
        [-10.7950, 6.3000],
        [-10.7950, 6.3045],
        [-10.8000, 6.3045],
        [-10.8000, 6.3000],
    ]],
};

function loadQueue() {
    const mod = require("../AssessmentQueueService");
    return {
        enqueueAssessmentSafely: mod.enqueueAssessmentSafely,
        AssessmentJobStatus: mod.AssessmentJobStatus,
        service: new mod.AssessmentQueueService(),
    };
}

function prepare(): jest.Mock {
    return require("../RiskService").__prepare;
}

function persist(): jest.Mock {
    return require("../RiskService").__persist;
}

/** A farm + its default whole-farm plot, exactly what buildPlotsForFarm creates. */
function seedFarm(farmId: string, plotId: string, polygon: any) {
    const farm = {
        id: farmId, name: `farm ${farmId}`, location: polygon,
        geometrySource: "surveyed", geometryStatus: "Valid", totalAreaHa: null,
    };
    const plot = {
        id: plotId, name: `plot ${plotId}`, farmId, farm,
        boundary: null, isDefault: true, isActive: true,
        areaHa: null, geometryHash: null, geometryVersion: 0,
    };
    tables.farm.rows.push(farm);
    tables.plot.rows.push(plot);
    return { farm, plot };
}

beforeEach(() => {
    tables = createTables();
    (global as any).__queueTables = tables;

    prepare().mockReset();
    prepare().mockImplementation(async (plotId: string) => {
        const plot = tables.plot.rows.find((p: any) => p.id === plotId);
        const farm = tables.farm.rows.find((f: any) => f.id === plot?.farmId);
        return {
            plot,
            farm,
            geometry: plot?.boundary ?? farm?.location,
            geometryResult: { overlapsExistingFarm: false, needsReview: false },
        };
    });

    persist().mockReset();
    persist().mockImplementation(async (plot: any, farm: any, _r: any, _g: any, _gr: any, opts: any) => {
        const row = {
            id: `ra-${tables.assessment.rows.length + 1}`,
            plotId: plot.id,
            farmId: farm.id,
            geometryHash: opts?.geometryHash ?? null,
            geometryVersion: opts?.geometryVersion ?? null,
            supersededByGeometryChange: false,
            whispVerified: true,
            source: "whisp_live",
        };
        tables.assessment.rows.push(row);
        return row;
    });
});

afterEach(() => {
    jest.resetModules();
});

describe("a committed farm yields a plot-level verdict with no staff action", () => {
    it("registration enqueue -> worker tick -> verdict carrying the plotId and geometryHash", async () => {
        const { enqueueAssessmentSafely, service, AssessmentJobStatus } = loadQueue();
        seedFarm("farm-e2e", "plot-e2e", SURVEYED_POLYGON);

        // 1. This is the ONLY thing the registration routes do.
        const summary = await enqueueAssessmentSafely("farm-e2e", "farmer registered (mobile live)");
        expect(summary.queued).toBe(1);

        const job = tables.job.rows[0];
        expect(job.plotId).toBe("plot-e2e");
        expect(job.farmId).toBe("farm-e2e");
        expect(job.status).toBe(AssessmentJobStatus.QUEUED);
        expect(job.geometryHash).toBeTruthy();
        expect(job.dedupeKey.startsWith("plot-e2e:")).toBe(true);

        // 2. Nobody clicks Assess: the worker drains the row.
        const { processed } = await service.tick(5);
        expect(processed).toBe(1);

        // 3. The verdict is PLOT-scoped — the fields the 104 manual
        //    whole-farm rows in production leave NULL.
        expect(tables.assessment.rows).toHaveLength(1);
        const verdict = tables.assessment.rows[0];
        expect(verdict.plotId).toBe("plot-e2e");
        expect(verdict.geometryHash).toBe(job.geometryHash);
        expect(verdict.source).toBe("whisp_live");

        expect(tables.job.rows[0].status).toBe(AssessmentJobStatus.COMPLETED);
        expect(tables.job.rows[0].assessmentId).toBe(verdict.id);
    });

    it("a retried enqueue of the SAME polygon creates no second job and no second verdict", async () => {
        const { enqueueAssessmentSafely, service } = loadQueue();
        seedFarm("farm-retry", "plot-retry", SURVEYED_POLYGON);

        await enqueueAssessmentSafely("farm-retry", "farmer registered (mobile live)");
        await service.tick(5);

        // The client retried the submission (lost success response).
        const second = await enqueueAssessmentSafely("farm-retry", "offline farmer sync");
        expect(second.queued).toBe(0);
        expect(second.reused).toBe(1);

        expect(tables.job.rows).toHaveLength(1);
        expect(tables.assessment.rows).toHaveLength(1);
    });

    it("a corrected boundary queues a FRESH job and retires the old verdict", async () => {
        const { enqueueAssessmentSafely, service, AssessmentJobStatus } = loadQueue();
        const { farm } = seedFarm("farm-fix", "plot-fix", SURVEYED_POLYGON);

        await enqueueAssessmentSafely("farm-fix", "farmer registered (mobile live)");
        await service.tick(5);
        expect(tables.assessment.rows).toHaveLength(1);
        const oldHash = tables.assessment.rows[0].geometryHash;

        // Staff corrects the parcel (PUT /farms/:id/boundary-evidence).
        farm.location = CORRECTED_POLYGON;
        const second = await enqueueAssessmentSafely("farm-fix", "boundary corrected");
        expect(second.queued).toBe(1);

        expect(tables.job.rows).toHaveLength(2);
        // The older verdict can never become the current rating again.
        expect(tables.assessment.rows[0].supersededByGeometryChange).toBe(true);
        expect(tables.assessment.rows[0].geometryHash).toBe(oldHash);

        await service.tick(5);
        const fresh = tables.assessment.rows[1];
        expect(fresh.plotId).toBe("plot-fix");
        expect(fresh.geometryHash).not.toBe(oldHash);
        expect(tables.job.rows[1].status).toBe(AssessmentJobStatus.COMPLETED);
    });

    it("a point-only farm is parked for boundary review and never sent to WhISP", async () => {
        const { enqueueAssessmentSafely, service, AssessmentJobStatus } = loadQueue();
        seedFarm("farm-point", "plot-point", { type: "Point", coordinates: [-10.8, 6.3] });

        const summary = await enqueueAssessmentSafely("farm-point", "farmer registered (mobile live)");
        expect(summary.queued).toBe(0);
        expect(summary.boundaryReview).toBe(1);

        const job = tables.job.rows[0];
        expect(job.status).toBe(AssessmentJobStatus.BOUNDARY_REVIEW);
        expect(job.boundaryReviewReason).toContain("point is a location, not a boundary");

        // The worker must not pick it up, and nothing reaches WhISP.
        await service.tick(5);
        expect(tables.assessment.rows).toHaveLength(0);
    });
});
