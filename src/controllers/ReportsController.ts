import { Request, Response } from "express";
import { SelectQueryBuilder } from "typeorm";
import { AppDataSource } from "../data-source";
import { UserRole } from "../entities/User";
import { Farmer } from "../entities/Farmer";
import { Farm } from "../entities/Farm";
import { Shipment } from "../entities/Shipment";
import { Batch } from "../entities/Batch";
import { License, LicenseStatus } from "../entities/License";
import { Permit, PermitStatus } from "../entities/Permit";
import { Inspection, InspectionStatus } from "../entities/Inspection";
import { QualityControl, QCResult } from "../entities/QualityControl";
import { successResponse, errorResponse } from "../utils/response";

/**
 * Shared shape for the query-string filters every dashboard indicator
 * (and its underlying drill-down) can be scoped by. All are OPTIONAL —
 * an unfiltered request returns platform-wide totals exactly as before.
 *
 *   dateFrom / dateTo   - ISO date strings, applied to the record's own
 *                          "registered/created" timestamp:
 *                            Farmer  -> farmer.createdAt
 *                            Farm    -> farm.createdAt
 *   county               - matched against Farmer.region (the field this
 *                           codebase already uses AS "county" - see
 *                           FarmerController.search()'s `county: f.region`
 *                           projection). Applied to farms via their
 *                           owning farmer's region.
 *   district              - Farmer.district (farms via owning farmer).
 *   commodity             - Farm's active commodity name. Checked against
 *                           BOTH the new Plot/PlotCommodity model AND the
 *                           legacy farm.cropType column, so it works
 *                           whether or not a farm has been migrated.
 *   gender                - Farmer.gender (Male/Female/Other).
 *   complianceStatus      - "Assessment Pending" | "Compliant" | "Needs Review" | "High Risk"
 *                           mapped onto Farm.lastRiskAssessmentDate +
 *                           riskLevel + geometryStatus using the EXACT
 *                           SAME rule as compliantFarms/assessmentPendingFarms
 *                           below, so a filtered count always matches an
 *                           unfiltered one restricted to that bucket.
 *                           "Compliant" here means "Assessed Low Risk,
 *                           Valid Geometry" - see complianceStatusWhereSql().
 *   verificationStatus    - Farmer.identityStatus (Verified/Unverified/Conflict).
 */
interface DashboardFilters {
    dateFrom?: string;
    dateTo?: string;
    county?: string;
    district?: string;
    commodity?: string;
    gender?: string;
    complianceStatus?: string;
    verificationStatus?: string;
}

function readFilters(req: Request): DashboardFilters {
    const q = req.query;
    const str = (v: any): string | undefined => {
        const s = Array.isArray(v) ? v[0] : v;
        return typeof s === "string" && s.trim() !== "" ? s.trim() : undefined;
    };
    return {
        dateFrom: str(q.dateFrom),
        dateTo: str(q.dateTo),
        county: str(q.county),
        district: str(q.district),
        commodity: str(q.commodity),
        gender: str(q.gender),
        complianceStatus: str(q.complianceStatus),
        verificationStatus: str(q.verificationStatus),
    };
}

// "Compliant" / "Needs Review" / "High Risk" bucket definitions - a
// SINGLE authoritative mapping used both to COUNT each bucket for the
// dashboard's risk-distribution pie AND to FILTER farms/farmers when a
// bucket's number or pie-slice is clicked, so the two can never disagree.
// IMPORTANT: `riskLevel` is a NON-NULLABLE column that defaults to "Low"
// at the database level (see Farm entity), and FarmController never sets
// it explicitly at creation time. That means a brand-new farm that has
// NEVER been through RiskService.analyzeFarm() still reads riskLevel ===
// "Low" even though no assessment has actually happened - the ONLY
// reliable signal that a farm has completed a risk assessment is
// `lastRiskAssessmentDate IS NOT NULL` (set exclusively, and always
// together with riskLevel, inside RiskService.analyzeFarm()). Without
// accounting for this, a never-assessed farm with a (coincidentally/
// defaulted) valid geometry would be silently counted as "Compliant",
// treating a missing assessment as a successful one.
//
//   Assessment Pending:               lastRiskAssessmentDate IS NULL
//                                     (assessment not yet completed -
//                                     riskLevel/geometryStatus are not
//                                     meaningful for this farm yet)
//   Compliant ("Assessed Low Risk,
//   Valid Geometry"):                 lastRiskAssessmentDate IS NOT NULL
//                                     AND riskLevel = Low AND
//                                     geometryStatus = Valid
//   Needs Review:                     lastRiskAssessmentDate IS NOT NULL
//                                     AND (riskLevel = Medium, OR
//                                     (riskLevel = Low but geometry is
//                                     not yet Valid))
//   High Risk:                        lastRiskAssessmentDate IS NOT NULL
//                                     AND riskLevel = High
//
// These four buckets are mutually exclusive and exhaustive: every farm
// falls into exactly one, so they always sum to totalFarms.
function complianceStatusWhereSql(alias: string, status: string): { sql: string; params: Record<string, any> } {
    if (status === "Assessment Pending") {
        return { sql: `${alias}.lastRiskAssessmentDate IS NULL`, params: {} };
    }
    if (status === "Compliant") {
        return {
            sql: `${alias}.lastRiskAssessmentDate IS NOT NULL AND ${alias}.riskLevel = :cs_low AND ${alias}.geometryStatus = :cs_valid`,
            params: { cs_low: "Low", cs_valid: "Valid" },
        };
    }
    if (status === "High Risk") {
        return { sql: `${alias}.lastRiskAssessmentDate IS NOT NULL AND ${alias}.riskLevel = :cs_high`, params: { cs_high: "High" } };
    }
    // "Needs Review" (default / anything else recognized)
    return {
        sql: `${alias}.lastRiskAssessmentDate IS NOT NULL AND (${alias}.riskLevel = :cs_medium OR (${alias}.riskLevel = :cs_low2 AND ${alias}.geometryStatus != :cs_valid2))`,
        params: { cs_medium: "Medium", cs_low2: "Low", cs_valid2: "Valid" },
    };
}

export class ReportsController {
    private farmerRepository = AppDataSource.getRepository(Farmer);
    private farmRepository = AppDataSource.getRepository(Farm);

    /**
     * Restrict a query to the farmers the requester is authorised to see.
     *
     * Mirrors FarmerController.getAll() EXACTLY, so the dashboard numbers and
     * the list/registry they drill into can never disagree about WHO is in
     * scope:
     *   - ADMIN / SUPER_ADMIN: no restriction (national totals).
     *   - INSPECTOR: farmers they personally registered
     *     (registeredByUserId = self) PLUS "legacy" farmers created before
     *     that column existed (registeredByUserId IS NULL).
     *   - anything else: unscoped here; the routes already gate who may call.
     *
     * `registeredByPath` is the SQL path to the FARMER's registeredByUserId
     * column in the surrounding query — "farmer.registeredByUserId" in both
     * helpers here, because both join the Farmer table as "farmer". (Using
     * the farmer's *id* would be wrong: that compares a farmer's primary key
     * against a user id, which can never match.)
     *
     * Returns false when no restriction applies, so callers can tell whether
     * the query was scoped.
     */
    private applyFarmerScope(qb: SelectQueryBuilder<any>, requester: any, registeredByPath = "farmer.registeredByUserId"): boolean {
        if (requester?.role !== UserRole.INSPECTOR) return false;
        qb.andWhere(
            `(${registeredByPath} = :scopeUserId OR ${registeredByPath} IS NULL)`,
            { scopeUserId: requester.id }
        );
        return true;
    }

    /**
     * Builds a Farm query-builder with every applicable filter applied via
     * a LEFT JOIN to `farmer` (needed for county/district/gender/
     * verificationStatus, which live on Farmer) and a LEFT JOIN to
     * `plots`/`plotCommodities` (needed for the commodity filter's
     * multi-commodity check). Shared by every farm-based indicator so the
     * "Ensure all dashboard totals match ... Farm Registry" requirement
     * holds by construction - every count is filtered identically.
     *
     * Pass `requester` to apply the same per-inspector visibility rule the
     * Farmer Registry uses (see applyFarmerScope).
     */
    private farmQuery(filters: DashboardFilters, requester?: any) {
        // IMPORTANT: do NOT LEFT JOIN plot/plotCommodity here. A farm can
        // have multiple plots (and a plot multiple active commodities), so
        // joining them fans a single farm row out into N rows. That fanout
        // is harmless for getCount()-style queries (TypeORM's getCount()
        // always does a COUNT(DISTINCT farm.id) under the hood) but it
        // SILENTLY INFLATES any SUM()/AVG() built on top of this same
        // query builder - e.g. totalMappedHectares summed farm.totalAreaHa
        // once per joined plot/commodity row instead of once per farm,
        // overstating the real hectare total. The commodity filter below
        // uses an EXISTS subquery instead, which has identical filtering
        // semantics without introducing any row fanout.
        const qb = this.farmRepository
            .createQueryBuilder("farm")
            .leftJoin("farm.farmer", "farmer");

        if (filters.dateFrom) qb.andWhere("farm.createdAt >= :dateFrom", { dateFrom: filters.dateFrom });
        if (filters.dateTo) qb.andWhere("farm.createdAt <= :dateTo", { dateTo: filters.dateTo + " 23:59:59" });
        if (filters.county) qb.andWhere("farmer.region ILIKE :county", { county: filters.county });
        if (filters.district) qb.andWhere("farmer.district ILIKE :district", { district: filters.district });
        if (filters.gender) qb.andWhere("farmer.gender = :gender", { gender: filters.gender });
        if (filters.verificationStatus) qb.andWhere("farmer.identityStatus = :vs", { vs: filters.verificationStatus });
        if (filters.commodity) {
            qb.andWhere(
                `(EXISTS (
                    SELECT 1 FROM plot p
                    INNER JOIN plot_commodity pc ON pc."plotId" = p.id
                    WHERE p."farmId" = farm.id AND p."isActive" = true AND pc."isActive" = true
                      AND pc."commodityName" ILIKE :commodity
                ) OR farm.cropType ILIKE :commodity)`,
                { commodity: `%${filters.commodity}%` }
            );
        }
        if (filters.complianceStatus) {
            const { sql, params } = complianceStatusWhereSql("farm", filters.complianceStatus);
            qb.andWhere(sql, params);
        }
        // Per-inspector visibility, matching FarmerController.getAll():
        // a farm is in scope when its owning farmer is the inspector's own
        // registration or a legacy record. No-op for ADMIN/SUPER_ADMIN.
        this.applyFarmerScope(qb, requester);
        return qb;
    }

    /** Same idea as farmQuery(), but rooted on Farmer for farmer-based indicators. */
    private farmerQuery(filters: DashboardFilters, requester?: any) {
        const qb = this.farmerRepository
            .createQueryBuilder("farmer")
            .leftJoin("farmer.farms", "farm");

        if (filters.dateFrom) qb.andWhere("farmer.createdAt >= :dateFrom", { dateFrom: filters.dateFrom });
        if (filters.dateTo) qb.andWhere("farmer.createdAt <= :dateTo", { dateTo: filters.dateTo + " 23:59:59" });
        if (filters.county) qb.andWhere("farmer.region ILIKE :county", { county: filters.county });
        if (filters.district) qb.andWhere("farmer.district ILIKE :district", { district: filters.district });
        if (filters.gender) qb.andWhere("farmer.gender = :gender", { gender: filters.gender });
        if (filters.verificationStatus) qb.andWhere("farmer.identityStatus = :vs", { vs: filters.verificationStatus });
        this.applyFarmerScope(qb, requester);
        return qb;
    }

    /**
     * SQL predicate for a farm that MEETS THE REGISTRATION REQUIREMENTS.
     *
     * This is the server-side counterpart of the admin panel's
     * src/pages/farmers/verifiedFarmHelpers.ts rule set (the Verified Farmer
     * List at /farmers/verified). The two MUST stay in step — if one changes,
     * change both, or the dashboard card and that list will disagree.
     *
     * `farmAlias` is the Farm alias in the surrounding query; `farmerAlias` is
     * the joined Farmer alias (needed for consent/isActive, which live on
     * Farmer).
     *
     * Rules:
     *   - farmer active, consent recorded
     *   - geometryStatus = 'Valid'
     *   - cropType known
     *   - calculatedAreaHa present and >= 0.05 ha (smaller polygons are
     *     degenerate and round to "0.0 ha" in the profile display)
     *   - totalAreaHa (declared) present
     *   - no overlapsExistingFarm, no boundaryReviewFlag
     *
     * NOTE ON SCOPE: this deliberately does NOT check identityStatus. It is a
     * data/geometry verdict about the RECORD, not an identity verdict about
     * the person, and the dashboard labels it as such.
     */
    private static readonly QUALIFYING_FARM_SQL =
        "COALESCE({farmer}.isActive, true) = true" +
        " AND {farmer}.consent = true" +
        " AND {farm}.geometryStatus = 'Valid'" +
        " AND {farm}.cropType IS NOT NULL AND btrim({farm}.cropType) <> ''" +
        " AND {farm}.calculatedAreaHa IS NOT NULL AND {farm}.calculatedAreaHa >= 0.05" +
        " AND {farm}.totalAreaHa IS NOT NULL" +
        " AND COALESCE({farm}.overlapsExistingFarm, false) = false" +
        " AND COALESCE({farm}.boundaryReviewFlag, false) = false";

    /** Render QUALIFYING_FARM_SQL against specific aliases. */
    private static qualifyingFarmSql(farmAlias: string, farmerAlias: string): string {
        return ReportsController.QUALIFYING_FARM_SQL
            .split("{farm}").join(farmAlias)
            .split("{farmer}").join(farmerAlias);
    }

    /**
     * Main dashboard indicator set. Every number below has ONE, clearly
     * separate calculation - per the "do not combine verification,
     * completeness and compliance into one percentage" rule, each of
     * verifiedFarmerRate / geometryValidRate / complianceRate is returned
     * independently and NEVER blended together.
     *
     * Accepts the DashboardFilters query params documented above; every
     * count/breakdown respects them identically, and `reportingPeriod` +
     * `generatedAt` are echoed back so the UI can show what window the
     * numbers describe and when they were computed.
     */
    async getDashboardStats(req: Request, res: Response) {
        try {
            const filters = readFilters(req);

            // Caller identity, used to apply the same per-inspector visibility
            // rule the Farmer Registry uses (see applyFarmerScope). ADMIN and
            // SUPER_ADMIN stay unscoped (national totals).
            const requester = (req as any).user;

            // ---- Farmer indicators ----
            const totalFarmers = await this.farmerQuery(filters, requester).getCount();

            // "Verified Farmers" = farmers with AT LEAST ONE qualifying farm
            // record, counted ONCE per farmer no matter how many qualifying
            // farms they hold. Uses the exact same requirement rules as the
            // Verified Farmer List (/farmers/verified) — see
            // QUALIFYING_FARM_SQL above.
            //
            // Rooted on farmQuery() (which already joins farmer and applies
            // every dashboard filter) and counted with COUNT(DISTINCT
            // farmer.id), because a farmer with N qualifying farms would
            // otherwise be counted N times. This is a data/geometry measure,
            // NOT identityStatus (every farmer currently has
            // identityStatus = 'Unverified', so an identity-based count is 0).
            const qualifyingFarmersRaw = await this.farmQuery(filters, requester)
                .select("COUNT(DISTINCT farmer.id)", "count")
                .andWhere(ReportsController.qualifyingFarmSql("farm", "farmer"))
                .getRawOne();
            const verifiedFarmers = parseInt(qualifyingFarmersRaw?.count || "0", 10);

            const genderRaw = await this.farmerQuery(filters, requester)
                .select("COALESCE(farmer.gender, 'Unspecified')", "gender")
                .addSelect("COUNT(DISTINCT farmer.id)", "count")
                .groupBy("farmer.gender")
                .getRawMany();
            const genderBreakdown = { Male: 0, Female: 0, Other: 0, Unspecified: 0 } as Record<string, number>;
            for (const row of genderRaw) {
                const key = (row.gender || "Unspecified").trim();
                const count = parseInt(row.count, 10);
                genderBreakdown[key] = (genderBreakdown[key] || 0) + count;
            }

            // ---- Farm indicators ----
            const totalFarms = await this.farmQuery(filters, requester).getCount();

            const totalMappedHectaresRaw = await this.farmQuery(filters, requester)
                .select("COALESCE(SUM(farm.totalAreaHa), 0)", "sum")
                .getRawOne();
            const totalMappedHectares = parseFloat(totalMappedHectaresRaw?.sum || "0");

            const farmsWithValidPolygons = await this.farmQuery(filters, requester)
                .andWhere("farm.geometryStatus = :valid", { valid: "Valid" })
                .getCount();

            const farmsNeedingCorrection = await this.farmQuery(filters, requester)
                .andWhere("farm.geometryStatus IN (:...needsCorrection)", { needsCorrection: ["Invalid", "Needs Review", "Missing"] })
                .getCount();

            // "Assessment Pending": farms that have NEVER completed a risk
            // assessment (lastRiskAssessmentDate IS NULL). Reported as its
            // own bucket/metric - never silently folded into "Compliant" or
            // "Needs Review".
            const assessmentPendingFarms = await this.farmQuery(filters, requester)
                .andWhere("farm.lastRiskAssessmentDate IS NULL")
                .getCount();
            const assessedFarms = totalFarms - assessmentPendingFarms;

            // "Compliant" ("Assessed Low Risk, Valid Geometry") now REQUIRES a
            // completed assessment in addition to Low risk + Valid geometry,
            // so a never-assessed farm can never be counted here.
            const compliantFarms = await this.farmQuery(filters, requester)
                .andWhere("farm.lastRiskAssessmentDate IS NOT NULL AND farm.riskLevel = :low AND farm.geometryStatus = :valid2", { low: "Low", valid2: "Valid" })
                .getCount();
            const mediumRiskFarms = await this.farmQuery(filters, requester)
                .andWhere("farm.lastRiskAssessmentDate IS NOT NULL AND (farm.riskLevel = :medium OR (farm.riskLevel = :low3 AND farm.geometryStatus != :valid3))", { medium: "Medium", low3: "Low", valid3: "Valid" })
                .getCount();
            const highRiskFarms = await this.farmQuery(filters, requester)
                .andWhere("farm.lastRiskAssessmentDate IS NOT NULL AND farm.riskLevel = :high", { high: "High" })
                .getCount();

            // ── ADDITIVE exposure metric: assessed but NOT verified ───────────
            // The four compliance buckets above (and every figure already
            // reported from them) key ONLY on `lastRiskAssessmentDate` +
            // `riskLevel` + `geometryStatus`. They are deliberately left
            // exactly as they are: reclassifying them now would silently move
            // numbers LACRA may already have published.
            //
            // But `lastRiskAssessmentDate` only proves that *an* assessment was
            // recorded — not that it was a VERIFIED one. 2033 marks every
            // pre-provenance row unverified, and the retired mock path also
            // stamped that date. So a farm can sit inside "Compliant" today on
            // the strength of a result that cannot actually be verified.
            //
            // Rather than change the buckets, we report that exposure as its
            // OWN number, so it is visible without moving any existing figure.
            // `unverifiedAssessmentFarms` is therefore a SUBSET of
            // `assessedFarms` (same `lastRiskAssessmentDate IS NOT NULL` gate),
            // narrowed to farms whose newest assessment is not verified.
            //
            // The verification test is the SQL twin of
            // `deriveAssessmentStatus()` — same helper the farm/farmer/public
            // endpoints use — so this metric can never disagree with what the
            // staff and public screens show. Like the helper, it inspects only
            // the NEWEST row (`ORDER BY "createdAt" DESC LIMIT 1`); a newer
            // flagged row correctly overrides an older verified one.
            //
            // Known, documented edge case: a farm with a RiskAssessment row but
            // a NULL `lastRiskAssessmentDate` is counted by the existing buckets
            // as "Assessment Pending", not "assessed" — so it is out of scope
            // for this metric by construction. (Changing that would mean
            // changing `assessmentPendingFarms`, which is exactly what we are
            // not doing here.)
            const unverifiedAssessmentFarms = await this.farmQuery(filters, requester)
                .andWhere("farm.lastRiskAssessmentDate IS NOT NULL")
                .andWhere(
                    `COALESCE((
                        SELECT (ra.source = :uv_source
                                AND ra."whispVerified" = true
                                AND ra."flaggedForReassessment" = false)
                        FROM risk_assessment ra
                        WHERE ra."farmId" = farm.id
                        ORDER BY ra."createdAt" DESC
                        LIMIT 1
                    ), false) = false`,
                    { uv_source: "whisp_live" }
                )
                .getCount();

            // Avoid division by zero; compliance % is ALWAYS reported
            // separately from verification/geometry rates (never blended).
            // complianceRate's denominator is ALL REGISTERED FARMS (totalFarms)
            // - that is, it is NOT scoped to assessed farms only, so a low
            // complianceRate can mean either "many farms failed assessment"
            // OR "many farms haven't been assessed yet". assessmentCoverageRate
            // (below) exists precisely to disambiguate between those two
            // cases and MUST always be shown alongside complianceRate, never
            // blended into it.
            const complianceRate = totalFarms > 0 ? (compliantFarms / totalFarms) * 100 : 0;
            const assessmentCoverageRate = totalFarms > 0 ? (assessedFarms / totalFarms) * 100 : 0;
            const verifiedFarmerRate = totalFarmers > 0 ? (verifiedFarmers / totalFarmers) * 100 : 0;
            const geometryValidRate = totalFarms > 0 ? (farmsWithValidPolygons / totalFarms) * 100 : 0;

            // Farms by county (Farmer.region, the field this codebase uses
            // as "county" everywhere else - see module doc comment above).
            const countyRaw = await this.farmQuery(filters, requester)
                .select("COALESCE(farmer.region, 'Unspecified')", "county")
                .addSelect("COUNT(DISTINCT farm.id)", "count")
                .groupBy("farmer.region")
                .orderBy("count", "DESC")
                .getRawMany();
            const farmsByCounty = countyRaw.map((r) => ({ county: r.county, count: parseInt(r.count, 10) }));

            // Farms by commodity - uses the NEW Plot/PlotCommodity model
            // first (distinct active commodity names across a farm's
            // active plots), falling back to the legacy single cropType
            // column only for farms that have no PlotCommodity rows at
            // all yet (pre-migration records). This avoids the old bug of
            // only ever reflecting a farm's single legacy cropType.
            // This query WANTS the plot/plotCommodity fanout (it groups by
            // commodity name and counts DISTINCT farms per group), so the
            // join is added locally here rather than in the shared
            // farmQuery() builder used by every other (non-grouped) count/
            // sum indicator above.
            const commodityFromPlotsRaw = await this.farmQuery(filters, requester)
                .leftJoin("farm.plots", "plot")
                .leftJoin("plot.plotCommodities", "pc")
                .andWhere("pc.isActive = true")
                .andWhere("plot.isActive = true")
                .select("pc.commodityName", "commodity")
                .addSelect("COUNT(DISTINCT farm.id)", "count")
                .groupBy("pc.commodityName")
                .getRawMany();
            const farmsByCommodity = commodityFromPlotsRaw.map((r) => ({ commodity: r.commodity, count: parseInt(r.count, 10) }));
            if (farmsByCommodity.length === 0) {
                // No farm has been through the multi-commodity flow yet
                // in this filtered set - fall back to legacy cropType so
                // the indicator is never silently empty.
                const legacyRaw = await this.farmQuery(filters, requester)
                    .andWhere("farm.cropType IS NOT NULL")
                    .select("farm.cropType", "commodity")
                    .addSelect("COUNT(DISTINCT farm.id)", "count")
                    .groupBy("farm.cropType")
                    .getRawMany();
                farmsByCommodity.push(...legacyRaw.map((r) => ({ commodity: r.commodity, count: parseInt(r.count, 10) })));
            }
            farmsByCommodity.sort((a, b) => b.count - a.count);

            // ---- Licenses & Permits ----
            // "Active" = currently valid for use (LICENSE_ISSUED/ACTIVE for
            // licenses, PERMIT_ISSUED for permits - the only Permit status
            // that represents a finished, usable permit) AND (no validTo
            // set, OR validTo is still in the future). "Expiring" = active
            // AND validTo falls within the next 30 days (configurable
            // below via EXPIRING_WINDOW_DAYS).
            const EXPIRING_WINDOW_DAYS = 30;
            const now = new Date();
            const expiringCutoff = new Date(now.getTime() + EXPIRING_WINDOW_DAYS * 24 * 60 * 60 * 1000);

            const licenseRepo = AppDataSource.getRepository(License);
            const permitRepo = AppDataSource.getRepository(Permit);

            const activeLicenses = await licenseRepo
                .createQueryBuilder("license")
                .where("license.status IN (:...activeStatuses)", { activeStatuses: [LicenseStatus.LICENSE_ISSUED, LicenseStatus.ACTIVE] })
                .andWhere("(license.validTo IS NULL OR license.validTo >= :now)", { now })
                .getCount();
            const expiringLicenses = await licenseRepo
                .createQueryBuilder("license")
                .where("license.status IN (:...activeStatuses2)", { activeStatuses2: [LicenseStatus.LICENSE_ISSUED, LicenseStatus.ACTIVE] })
                .andWhere("license.validTo IS NOT NULL AND license.validTo >= :now2 AND license.validTo <= :cutoff", { now2: now, cutoff: expiringCutoff })
                .getCount();

            const activePermits = await permitRepo
                .createQueryBuilder("permit")
                .where("permit.status = :issued", { issued: PermitStatus.PERMIT_ISSUED })
                .andWhere("(permit.validTo IS NULL OR permit.validTo >= :now3)", { now3: now })
                .getCount();
            const expiringPermits = await permitRepo
                .createQueryBuilder("permit")
                .where("permit.status = :issued2", { issued2: PermitStatus.PERMIT_ISSUED })
                .andWhere("permit.validTo IS NOT NULL AND permit.validTo >= :now4 AND permit.validTo <= :cutoff2", { now4: now, cutoff2: expiringCutoff })
                .getCount();

            // ---- Inspections & Quality ----
            const inspectionRepo = AppDataSource.getRepository(Inspection);
            const activeInspections = await inspectionRepo
                .createQueryBuilder("inspection")
                .where("inspection.status IN (:...activeInspStatuses)", { activeInspStatuses: [InspectionStatus.SCHEDULED, InspectionStatus.IN_PROGRESS] })
                .getCount();

            const qcRepo = AppDataSource.getRepository(QualityControl);
            const pendingQualityTests = await qcRepo
                .createQueryBuilder("qc")
                .where("qc.result = :pending", { pending: QCResult.PENDING })
                .getCount();

            // ---- Traceability & Shipments ----
            // "Traceable batches" = batches that can be traced back to a
            // specific farm/plot/commodity source (Task A's traceability
            // model) rather than an unattributed pooled batch.
            const batchRepo = AppDataSource.getRepository(Batch);
            const traceableBatches = await batchRepo
                .createQueryBuilder("batch")
                .where("batch.farmId IS NOT NULL")
                .getCount();
            const totalBatches = await batchRepo.count();

            // "Active shipments" = any shipment that has left DRAFT (i.e.
            // is actually moving through the export pipeline: VALIDATED,
            // ISSUED, or SHIPPED) as opposed to an unsubmitted draft.
            const shipmentRepo = AppDataSource.getRepository(Shipment);
            const shipments = await shipmentRepo.find();
            const shipmentStats = {
                DRAFT: shipments.filter((s) => s.status === "DRAFT").length,
                VALIDATED: shipments.filter((s) => s.status === "VALIDATED").length,
                ISSUED: shipments.filter((s) => s.status === "ISSUED").length,
                SHIPPED: shipments.filter((s) => s.status === "SHIPPED").length,
            };
            const activeShipments = shipmentStats.VALIDATED + shipmentStats.ISSUED + shipmentStats.SHIPPED;

            // ---- Registration trend (last 6 real calendar months, zero-filled) ----
            const trendQb = this.farmerRepository
                .createQueryBuilder("farmer")
                .select("TO_CHAR(farmer.createdAt, 'YYYY-MM')", "monthKey")
                .addSelect("COUNT(farmer.id)", "count")
                .groupBy("TO_CHAR(farmer.createdAt, 'YYYY-MM')")
                .orderBy("TO_CHAR(farmer.createdAt, 'YYYY-MM')", "ASC");
            if (filters.county) trendQb.andWhere("farmer.region ILIKE :county", { county: filters.county });
            if (filters.district) trendQb.andWhere("farmer.district ILIKE :district", { district: filters.district });
            if (filters.gender) trendQb.andWhere("farmer.gender = :gender", { gender: filters.gender });
            if (filters.verificationStatus) trendQb.andWhere("farmer.identityStatus = :vs", { vs: filters.verificationStatus });
            const rawTrend = await trendQb.getRawMany();
            const countByMonthKey = new Map<string, number>(rawTrend.map((r) => [r.monthKey, parseInt(r.count, 10)]));
            const registrationTrend: { month: string; count: number }[] = [];
            for (let i = 5; i >= 0; i--) {
                const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
                const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
                const monthLabel = d.toLocaleString("en-US", { month: "short" });
                registrationTrend.push({ month: monthLabel, count: countByMonthKey.get(monthKey) || 0 });
            }

            // Reporting period: explicit if the caller supplied a date
            // range filter, otherwise "All time" (the platform's full
            // history) - always stated so the UI never leaves users
            // guessing what window a number covers.
            const reportingPeriod = filters.dateFrom || filters.dateTo
                ? `${filters.dateFrom || 'Earliest record'} to ${filters.dateTo || 'Present'}`
                : "All time";

            return successResponse(res, {
                reportingPeriod,
                generatedAt: now.toISOString(),
                filtersApplied: filters,

                // Farmer indicators
                totalFarmers,
                verifiedFarmers,
                verifiedFarmerRate: parseFloat(verifiedFarmerRate.toFixed(1)),
                genderBreakdown,

                // Farm / geometry indicators
                totalFarms,
                totalMappedHectares: parseFloat(totalMappedHectares.toFixed(2)),
                farmsWithValidPolygons,
                farmsNeedingCorrection,
                geometryValidRate: parseFloat(geometryValidRate.toFixed(1)),

                // Compliance / risk indicators (kept SEPARATE from verification/geometry rates)
                // compliantFarms = "Assessed Low Risk, Valid Geometry": a completed
                // assessment AND riskLevel='Low' AND geometryStatus='Valid'.
                // complianceRate's denominator is ALL REGISTERED FARMS (totalFarms) -
                // label it as such in the UI. assessmentPendingFarms/assessedFarms/
                // assessmentCoverageRate are SEPARATE metrics about whether a farm
                // has been assessed at all, regardless of the result.
                compliantFarms,
                mediumRiskFarms,
                highRiskFarms,
                complianceRate: parseFloat(complianceRate.toFixed(1)),
                complianceDenominatorLabel: "All registered farms",
                assessmentPendingFarms,
                assessedFarms,
                assessmentCoverageRate: parseFloat(assessmentCoverageRate.toFixed(1)),

                // ADDITIVE exposure metric (does NOT alter any bucket above).
                // Of the `assessedFarms` above, how many have NO verified
                // assessment behind them — i.e. their newest RiskAssessment is
                // legacy/mock-derived or flagged, so the recorded result cannot
                // be trusted as a compliance rating. Reported alongside the
                // existing figures rather than folded into them, so previously
                // published compliance numbers keep their original meaning.
                // Always <= assessedFarms.
                unverifiedAssessmentFarms,

                // Legacy aliases (kept so any not-yet-updated caller of this
                // endpoint doesn't break): activeRisks === highRiskFarms,
                // mediumRisks === mediumRiskFarms, geometryNeedsAttentionCount === farmsNeedingCorrection.
                activeRisks: highRiskFarms,
                mediumRisks: mediumRiskFarms,
                geometryNeedsAttentionCount: farmsNeedingCorrection,

                // Breakdown indicators
                farmsByCounty,
                farmsByCommodity,

                // Licensing
                activeLicenses,
                expiringLicenses,
                activePermits,
                expiringPermits,
                expiringWindowDays: EXPIRING_WINDOW_DAYS,

                // Inspectorate / QC / traceability / logistics
                activeInspections,
                pendingQualityTests,
                traceableBatches,
                totalBatches,
                activeShipments,
                shipmentStats,

                registrationTrend,
            });
        } catch (error: any) {
            console.error("Error generating reports", error);
            return errorResponse(res, "Error generating reports", [error.message], 500);
        }
    }

    /**
     * LEGACY endpoint - kept for backward compatibility with any caller
     * still hitting /reports/farm-mapping-stats directly. Its data is now
     * a strict subset of getDashboardStats() above (which is the endpoint
     * the rebuilt Dashboard.tsx actually calls), reimplemented here using
     * the SAME farmQuery/farmerQuery filtering helpers so the two never
     * drift apart. `farmsWithPolygon` here is now based on the real
     * `geometryStatus` field rather than a raw GeoJSON type check, fixing
     * the previous bug where a nominally-Polygon-typed but geometrically
     * INVALID farm still counted as "has polygon".
     */
    async getFarmMappingStats(req: Request, res: Response) {
        try {
            const filters = readFilters(req);

            // Caller identity, used to apply the same per-inspector visibility
            // rule the Farmer Registry uses (see applyFarmerScope). ADMIN and
            // SUPER_ADMIN stay unscoped (national totals).
            const requester = (req as any).user;
            const totalFarmers = await this.farmerQuery(filters, requester).getCount();
            const totalFarms = await this.farmQuery(filters, requester).getCount();

            const genderRaw = await this.farmerQuery(filters, requester)
                .select("COALESCE(farmer.gender, 'Unspecified')", "gender")
                .addSelect("COUNT(DISTINCT farmer.id)", "count")
                .groupBy("farmer.gender")
                .getRawMany();
            const genderBreakdown = { Male: 0, Female: 0, Other: 0, Unspecified: 0 } as Record<string, number>;
            for (const row of genderRaw) {
                const key = (row.gender || "Unspecified").trim();
                genderBreakdown[key] = (genderBreakdown[key] || 0) + parseInt(row.count, 10);
            }

            const cropRaw = await this.farmQuery(filters, requester)
                .select("farm.cropType", "cropType")
                .addSelect("COUNT(DISTINCT farm.id)", "count")
                .groupBy("farm.cropType")
                .getRawMany();
            const cropBreakdown = cropRaw
                .filter((r) => r.cropType)
                .map((r) => ({ cropType: r.cropType, count: parseInt(r.count, 10) }))
                .sort((a, b) => b.count - a.count);

            const farmsWithPolygon = await this.farmQuery(filters, requester).andWhere("farm.geometryStatus = :valid", { valid: "Valid" }).getCount();
            const farmsWithPointOnly = totalFarms - farmsWithPolygon;

            return successResponse(res, {
                totalFarmers,
                totalFarms,
                genderBreakdown,
                cropBreakdown,
                farmsWithPolygon,
                farmsWithPointOnly,
            });
        } catch (error: any) {
            console.error("Error generating farm mapping stats", error);
            return errorResponse(res, "Error generating farm mapping stats", [error.message], 500);
        }
    }

    /**
     * Calculation-details endpoint for the "compliance percentage" drill-
     * down: returns the exact numerator/denominator and rule text behind
     * complianceRate, plus the SAME filters, so clicking the compliance %
     * on the dashboard can open a page that shows precisely how it was
     * computed (per the "Clicking the compliance percentage opens its
     * calculation details" requirement).
     */
    async getComplianceCalculationDetails(req: Request, res: Response) {
        try {
            const filters = readFilters(req);

            // Caller identity, used to apply the same per-inspector visibility
            // rule the Farmer Registry uses (see applyFarmerScope). ADMIN and
            // SUPER_ADMIN stay unscoped (national totals).
            const requester = (req as any).user;
            const totalFarms = await this.farmQuery(filters, requester).getCount();

            // "Assessed Low Risk, Valid Geometry" now REQUIRES a completed
            // assessment (lastRiskAssessmentDate IS NOT NULL) in addition to
            // riskLevel='Low' AND geometryStatus='Valid'. This excludes
            // never-assessed farms, which previously could be silently
            // counted here due to riskLevel's non-nullable DB default of
            // "Low".
            const compliantFarms = await this.farmQuery(filters, requester)
                .andWhere("farm.lastRiskAssessmentDate IS NOT NULL AND farm.riskLevel = :low AND farm.geometryStatus = :valid", { low: "Low", valid: "Valid" })
                .getCount();

            // "Assessment Pending": farms with no completed risk assessment
            // at all - a SEPARATE metric from compliance, never blended in.
            const assessmentPendingFarms = await this.farmQuery(filters, requester)
                .andWhere("farm.lastRiskAssessmentDate IS NULL")
                .getCount();
            const assessedFarms = totalFarms - assessmentPendingFarms;

            const nonCompliantFarms = totalFarms - compliantFarms;
            const complianceRate = totalFarms > 0 ? (compliantFarms / totalFarms) * 100 : 0;
            const assessmentCoverageRate = totalFarms > 0 ? (assessedFarms / totalFarms) * 100 : 0;

            // ADDITIVE: same definition as the main indicator set - see the
            // long comment there. Reported here so the drill-down that explains
            // complianceRate also explains how much of `assessedFarms` cannot
            // be verified. Does not change numerator/denominator/complianceRate.
            const unverifiedAssessmentFarms = await this.farmQuery(filters, requester)
                .andWhere("farm.lastRiskAssessmentDate IS NOT NULL")
                .andWhere(
                    `COALESCE((
                        SELECT (ra.source = :uv_source
                                AND ra."whispVerified" = true
                                AND ra."flaggedForReassessment" = false)
                        FROM risk_assessment ra
                        WHERE ra."farmId" = farm.id
                        ORDER BY ra."createdAt" DESC
                        LIMIT 1
                    ), false) = false`,
                    { uv_source: "whisp_live" }
                )
                .getCount();

            return successResponse(res, {
                rule: "A farm is counted as 'Assessed Low Risk, Valid Geometry' only if it has (1) a COMPLETED risk assessment (lastRiskAssessmentDate is set), (2) a Low risk result, AND (3) a Valid GPS boundary (geometryStatus = 'Valid'). A farm with no completed assessment is counted separately as 'Assessment Pending' and is NEVER included in the compliant numerator, even if its (unassessed, database-defaulted) riskLevel happens to read 'Low'. Any assessed farm with Medium/High risk, or an Invalid/Needs Review/Missing GPS boundary, is also excluded from the numerator.",
                numerator: compliantFarms,
                denominator: totalFarms,
                denominatorLabel: "All registered farms",
                nonCompliantFarms,
                complianceRate: parseFloat(complianceRate.toFixed(1)),
                // Separate, non-blended metric: how many farms have been
                // assessed at all (regardless of result), out of all
                // registered farms.
                assessmentPendingFarms,
                assessedFarms,
                assessmentCoverageRate: parseFloat(assessmentCoverageRate.toFixed(1)),
                // ADDITIVE: how much of `assessedFarms` has no verified
                // assessment behind it. Reported, never subtracted from
                // `numerator` — complianceRate keeps its published meaning.
                unverifiedAssessmentFarms,
                filtersApplied: filters,
            });
        } catch (error: any) {
            console.error("Error generating compliance calculation details", error);
            return errorResponse(res, "Error generating compliance calculation details", [error.message], 500);
        }
    }
}
