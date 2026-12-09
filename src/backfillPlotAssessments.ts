/**
 * Backfill automatic plot-level WhISP screening for farms registered before the
 * registration paths were wired to the assessment queue.
 *
 * WHY THIS EXISTS
 * ---------------
 * POST /auth/register-farmer (mobile live) and POST /farmers (admin panel) used
 * to save farms and their plots without ever adding them to assessment_job, so
 * no satellite screening happened until a member of staff pressed "Assess".
 * Only POST /farmers/offline-sync queued anything. Both registration paths now
 * enqueue, but every farm collected before that change is still unscreened — as
 * of the audit that prompted this work, 450 farms created since 20 Nov had zero
 * jobs and only 5.8% had any assessment at all.
 *
 * SAFE BY DEFAULT
 * ---------------
 * Running with no flags performs a DRY RUN: it reports exactly what it would do
 * and writes nothing. Production execution requires the explicit `--apply`
 * flag, so an accidental invocation on a large database cannot rewrite state.
 *
 * WHAT COUNTS AS "NEEDS SCREENING"
 * --------------------------------
 * A plot needs a job when its CURRENT polygon has neither:
 *   - an open job (queued / assessing), nor
 *   - a completed job whose geometryHash still matches the plot's current one,
 *   - nor a current (non-superseded) plot-level verdict for that same hash.
 *
 * Deduplication is the queue's own: dedupeKey = "${plotId}:${sha256(polygon)}".
 * Because the key includes the hash, a corrected boundary is genuinely
 * different work and gets a fresh job, while re-running this script against an
 * unchanged database finds everything already covered and queues nothing.
 *
 * A MANUAL FARM-LEVEL ASSESSMENT DOES NOT COUNT AS COVERAGE
 * ---------------------------------------------------------
 * risk_assessment rows written by the old "Assess" button have plotId = NULL
 * and geometryHash = NULL. They score the whole farm, never a parcel, so they
 * cannot stand in for a plot-level verdict. Every coverage check below filters
 * on plotId, which makes such a row invisible here by construction — the plot
 * is still queued. This is deliberate: 104 of the 161 existing assessments had
 * plotId NULL, so treating them as coverage would have masked almost every
 * unscreened parcel in the database.
 *
 * USAGE
 * -----
 *   # dry run (default) - reports only, writes nothing
 *   npx ts-node src/backfillPlotAssessments.ts
 *
 *   # dry run for a single farm, with a sample of the decisions
 *   npx ts-node src/backfillPlotAssessments.ts --farm-id <uuid> --sample 20
 *
 *   # apply (production execution - requires separate approval)
 *   npx ts-node src/backfillPlotAssessments.ts --apply
 *
 *   # apply for a bounded batch first, then re-run
 *   npx ts-node src/backfillPlotAssessments.ts --apply --limit 50
 *
 * Flags: --apply | --dry-run, --farm-id <uuid>, --limit <n>, --sample <n>, --quiet
 *
 * The script NEVER calls WhISP itself. It only inserts queue rows; the existing
 * background worker performs the analysis, exactly as it does for a live sync.
 */

import { Repository } from "typeorm";
import { AppDataSource } from "./data-source";
import { AssessmentJob } from "./entities/AssessmentJob";
import { Farm } from "./entities/Farm";
import { Plot } from "./entities/Plot";
import { RiskAssessment } from "./entities/RiskAssessment";
import { assessmentQueue, AssessmentJobStatus } from "./services/AssessmentQueueService";
import { assessmentDedupeKey } from "./services/GeometryVersioning";

interface Options {
    apply: boolean;
    farmId?: string;
    limit?: number;
    sample: number;
    quiet: boolean;
}

interface Report {
    plotsConsidered: number;
    eligible: number;
    alreadyCovered: number;
    boundaryReview: number;
    boundaryReviewAlreadyRecorded: number;
    queued: number;
    failed: number;
    failures: Array<{ plotId: string; plotName: string; error: string }>;
    samples: Array<Record<string, string>>;
}

function parseArgs(argv: string[]): Options {
    const opts: Options = { apply: false, sample: 10, quiet: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "--apply") opts.apply = true;
        else if (a === "--dry-run") opts.apply = false;
        else if (a === "--quiet") opts.quiet = true;
        else if (a === "--farm-id") opts.farmId = argv[++i];
        else if (a.startsWith("--farm-id=")) opts.farmId = a.split("=")[1];
        else if (a === "--limit") opts.limit = parseInt(argv[++i], 10);
        else if (a.startsWith("--limit=")) opts.limit = parseInt(a.split("=")[1], 10);
        else if (a === "--sample") opts.sample = parseInt(argv[++i], 10);
        else if (a.startsWith("--sample=")) opts.sample = parseInt(a.split("=")[1], 10);
        else if (a === "--help" || a === "-h") {
            console.log(
                [
                    "Backfill plot-level WhISP screening.",
                    "",
                    "  --dry-run           report only (default)",
                    "  --apply             actually insert queue rows",
                    "  --farm-id <uuid>    restrict to one farm",
                    "  --limit <n>         stop after n plots",
                    "  --sample <n>        print n sample decisions (default 10)",
                    "  --quiet             suppress per-plot sample output",
                ].join("\n")
            );
            process.exit(0);
        } else {
            console.error(`Unknown argument: ${a} (try --help)`);
            process.exit(2);
        }
    }
    if (opts.limit !== undefined && !(opts.limit > 0)) {
        console.error("--limit must be a positive integer");
        process.exit(2);
    }
    if (!(opts.sample >= 0)) opts.sample = 0;
    return opts;
}

/**
 * Decides whether a plot's CURRENT polygon is already covered.
 *
 * Coverage means a job exists for exactly this geometry (dedupeKey includes the
 * polygon hash), OR a non-superseded plot-level verdict exists for it. Anything
 * else — including a completed job for an OLDER polygon — counts as uncovered,
 * because the current boundary has genuinely never been screened.
 *
 * Plot-level in both cases: a risk_assessment row with plotId NULL is a manual
 * whole-farm assessment and is excluded by the plotId filter below.
 */
async function isCovered(
    plotId: string,
    geometryHash: string,
    jobRepo: Repository<AssessmentJob>,
    assessmentRepo: Repository<RiskAssessment>,
): Promise<boolean> {
    const key = assessmentDedupeKey(plotId, geometryHash);

    const job = await jobRepo.findOne({ where: { dedupeKey: key } });
    if (job) {
        // boundary_review is NOT coverage: nothing was ever sent to WhISP.
        // Any other status for this exact polygon (queued, assessing, completed,
        // or a retryable failure) is an existing, deliberate attempt.
        if (job.status !== AssessmentJobStatus.BOUNDARY_REVIEW) return true;
    }

    const verdict = await assessmentRepo.findOne({
        where: { plotId, geometryHash, supersededByGeometryChange: false },
    });
    return verdict !== null;
}

/** Formats one plot's outcome for the sample table. */
function sampleRow(
    farmName: string | undefined,
    plotName: string,
    plotId: string,
    decision: string,
    detail: string,
): Record<string, string> {
    return {
        farm: farmName ?? "-",
        plot: plotName,
        plotId: plotId.slice(0, 8),
        decision,
        detail,
    };
}

async function run(opts: Options): Promise<number> {
    const jobRepo = AppDataSource.getRepository(AssessmentJob);
    const plotRepo = AppDataSource.getRepository(Plot);
    const farmRepo = AppDataSource.getRepository(Farm);
    const assessmentRepo = AppDataSource.getRepository(RiskAssessment);

    const report: Report = {
        plotsConsidered: 0,
        eligible: 0,
        alreadyCovered: 0,
        boundaryReview: 0,
        boundaryReviewAlreadyRecorded: 0,
        queued: 0,
        failed: 0,
        failures: [],
        samples: [],
    };

    const where: any = { isActive: true };
    if (opts.farmId) where.farmId = opts.farmId;

    const plots = await plotRepo.find({
        where,
        relations: ["farm"],
        order: { createdAt: "ASC" },
    });

    for (const plot of plots) {
        if (opts.limit !== undefined && report.plotsConsidered >= opts.limit) break;
        report.plotsConsidered++;

        const farm = plot.farm ?? (await farmRepo.findOne({ where: { id: plot.farmId } }));
        if (!farm) {
            report.failed++;
            report.failures.push({
                plotId: plot.id,
                plotName: plot.name,
                error: "Plot references a farm that does not exist.",
            });
            continue;
        }

        // Eligibility is the queue's own rule, not a re-implementation: the same
        // geometry resolution (plot boundary, else the farm boundary for the
        // default plot only), the same provenance gates, the same validation.
        // This is what keeps the backfill from ever disagreeing with a live sync.
        let eligibility;
        try {
            eligibility = await assessmentQueue.evaluateEligibility(plot as any, farm as any);
        } catch (err: any) {
            report.failed++;
            report.failures.push({
                plotId: plot.id,
                plotName: plot.name,
                error: `Eligibility check threw: ${err?.message}`,
            });
            continue;
        }

        // ── Ineligible: belongs to boundary review, not to WhISP ──────────
        if (!eligibility.eligible) {
            report.boundaryReview++;

            // Has this plot already been parked with a reason? enqueueing again
            // only refreshes the wording, so the count tells staff whether the
            // review queue already knows about it.
            const existingReview = await jobRepo.findOne({
                where: { dedupeKey: `${plot.id}:no-polygon` },
            });
            if (existingReview) {
                report.boundaryReviewAlreadyRecorded++;
                if (report.samples.length < opts.sample) {
                    report.samples.push(sampleRow(
                        farm.name, plot.name, plot.id,
                        "boundary review (already recorded)",
                        existingReview.boundaryReviewReason ?? eligibility.reason,
                    ));
                }
                // Dry run must not touch anything; apply refreshes the reason so a
                // more specific message (e.g. point-only) replaces a generic one.
                if (opts.apply) {
                    try {
                        await assessmentQueue.enqueueForPlotEntity(plot as any, farm as any);
                    } catch (err: any) {
                        report.failed++;
                        report.failures.push({
                            plotId: plot.id, plotName: plot.name,
                            error: `Boundary-review refresh failed: ${err?.message}`,
                        });
                    }
                }
                continue;
            }

            if (report.samples.length < opts.sample) {
                report.samples.push(sampleRow(
                    farm.name, plot.name, plot.id,
                    opts.apply ? "boundary review (parked)" : "would park for boundary review",
                    eligibility.reason,
                ));
            }
            if (opts.apply) {
                try {
                    await assessmentQueue.enqueueForPlotEntity(plot as any, farm as any);
                } catch (err: any) {
                    report.failed++;
                    report.failures.push({
                        plotId: plot.id, plotName: plot.name,
                        error: `Boundary-review write failed: ${err?.message}`,
                    });
                }
            }
            continue;
        }

        // ── Eligible: is this exact polygon already covered? ──────────────
        report.eligible++;
        const hash = eligibility.geometryHash;

        const covered = await isCovered(plot.id, hash, jobRepo, assessmentRepo);
        if (covered) {
            report.alreadyCovered++;
            if (report.samples.length < opts.sample) {
                report.samples.push(sampleRow(
                    farm.name, plot.name, plot.id,
                    "already covered", `sha256 ${hash.slice(0, 12)}`,
                ));
            }
            continue;
        }

        if (report.samples.length < opts.sample) {
            report.samples.push(sampleRow(
                farm.name, plot.name, plot.id,
                opts.apply ? "queued" : "would queue",
                `sha256 ${hash.slice(0, 12)}`,
            ));
        }

        if (!opts.apply) {
            // Dry run counts what WOULD be queued so the numbers match an apply.
            report.queued++;
            continue;
        }

        // ── Apply: hand off to the queue, which owns dedupe + versions ────
        try {
            const r = await assessmentQueue.enqueueForPlotEntity(plot as any, farm as any);
            if (r.created || r.job) report.queued++;
            else report.failed++;
        } catch (err: any) {
            report.failed++;
            report.failures.push({
                plotId: plot.id,
                plotName: plot.name,
                error: err?.message ?? String(err),
            });
            console.error(`[backfill] Failed to queue plot ${plot.id} (${plot.name}): ${err?.message}`);
        }
    }

    printReport(report, opts);
    return report.failed > 0 ? 1 : 0;
}

function printReport(report: Report, opts: Options): void {
    const line = "─".repeat(60);
    console.log("");
    console.log(line);
    console.log(opts.apply
        ? "PLOT ASSESSMENT BACKFILL — APPLY (writes were performed)"
        : "PLOT ASSESSMENT BACKFILL — DRY RUN (nothing was written)");
    console.log(line);
    console.log(`  Plots considered          ${report.plotsConsidered}`);
    console.log(`  Eligible for WhISP        ${report.eligible}`);
    console.log(`  Already covered           ${report.alreadyCovered}`);
    console.log(`  Boundary review           ${report.boundaryReview}`);
    console.log(`    of which already parked ${report.boundaryReviewAlreadyRecorded}`);
    console.log(`  ${opts.apply ? "Queued                    " : "Would queue               "} ${report.queued}`);
    console.log(`  Failed                    ${report.failed}`);
    console.log(line);

    if (report.samples.length > 0) {
        console.log("");
        console.log("Sample decisions:");
        for (const s of report.samples) {
            console.log(
                `  ${s.decision.padEnd(38)} ${s.farm} / ${s.plot} [${s.plotId}]` +
                (s.detail ? `\n      ${s.detail}` : "")
            );
        }
    }

    if (report.failures.length > 0) {
        console.log("");
        console.log("Failures (requeue these):");
        for (const f of report.failures) {
            console.log(`  plot ${f.plotId} (${f.plotName}): ${f.error}`);
        }
    }

    // Distinct, actionable next step rather than a vague "look at the notes".
    const needsWork = report.plotsConsidered - report.alreadyCovered;
    if (!opts.apply && needsWork > 0) {
        console.log("");
        console.log(`Re-run with --apply to queue the ${report.queued} uncovered eligible plot(s).`);
        console.log("Production execution requires separate approval.");
    }
    console.log("");
}

async function main(): Promise<void> {
    const opts = parseArgs(process.argv.slice(2));

    console.log(`Connecting to the database${opts.apply ? "" : " (read-only dry run)"}...`);
    await AppDataSource.initialize();

    let code = 0;
    try {
        code = await run(opts);
    } finally {
        // The worker never started here, so there is nothing to stop; but the
        // pool must be closed or node will hang on an open handle.
        await AppDataSource.destroy();
    }

    if (opts.apply) {
        // The queue rows are written. The API process's own worker drains them
        // (it polls every ASSESSMENT_WORKER_INTERVAL_MS, default 15s), so this
        // script deliberately does not run the analysis itself.
        console.log("Queue rows written. The API's background worker will drain them.");
        console.log("Monitor with: SELECT status, count(*) FROM assessment_job GROUP BY 1;");
    }
    process.exit(code);
}

if (require.main === module) {
    main().catch((err) => {
        console.error("Backfill failed:", err);
        process.exit(1);
    });
}
