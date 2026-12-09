/**
 * Identity of the build that is currently RUNNING on this process.
 *
 * WHY THIS EXISTS: after the farmer-registration email fix was pushed, there
 * was no way to tell which commit Render was actually serving. The service was
 * demonstrably *up* (`GET /` returned 200, `GET /api/batches` returned 401 --
 * i.e. the route existed and auth was enforced), but "up" is not "current".
 * A deploy that quietly failed, a build that was skipped, or a rollback all
 * look identical from the outside. That is an unacceptable blind spot for a
 * fix that only takes effect once it is live, so the running commit is now
 * readable from the process itself.
 *
 * NOT THE SAME THING AS appVersion.ts: that module reads the *inbound client*
 * version off request headers (which APK called us). This module describes
 * *us* -- the server build. Combining the two answers "this build of the API
 * served that build of the app", which is what incident reports actually need.
 *
 * THE COMMIT IS RESOLVED FROM THE ENVIRONMENT, NOT FROM GIT: the deployed
 * artifact is `dist/`, which has no `.git` directory, and shelling out to
 * `git rev-parse` at request time would be both slow and unavailable in the
 * runtime container. Render injects RENDER_GIT_COMMIT into the service
 * environment, so that is read first; GIT_COMMIT and COMMIT_SHA are accepted
 * as generic fallbacks for other hosts and for local CI runs.
 *
 * "unknown" IS A REAL ANSWER, NOT A FAILURE: when none of those variables are
 * set -- the normal case for `npm run dev` on a laptop -- the commit is
 * reported as "unknown" rather than faked. A caller must treat "unknown" as
 * "this process cannot identify its build", which is meaningful information
 * (e.g. it rules out a Render deploy), never as a parse error to be hidden.
 */

/** Commits are 40 hex chars (SHA-1) or 64 (SHA-256 repos); short SHAs are 7+. */
const COMMIT_PATTERN = /^[0-9a-f]{7,64}$/i;

/** No real git ref is longer than this; caps a hostile/garbled env value. */
const MAX_COMMIT_LENGTH = 64;

export interface BuildInfo {
    /** Full or short commit SHA of the running build, or "unknown". */
    commit: string;
    /** Deployment/release label if one was supplied, otherwise "unknown". */
    serviceVersion: string;
    /** `package.json` version baked into the build. */
    packageVersion: string;
    /** Where the commit value came from, so a surprising value is traceable. */
    commitSource: string;
    /** ISO-8601 UTC time this Node process started. */
    startedAt: string;
    /** Seconds this process has been up, rounded down. */
    uptimeSeconds: number;
    /** Deployment environment label, e.g. "production" / "development". */
    environment: string;
}

/**
 * Reduce a raw environment value to a commit-looking string, or "unknown".
 *
 * Rejects anything that is not hex of a plausible length. This deliberately
 * does NOT try to be clever about "refs/heads/main" or "HEAD" -- Render always
 * supplies a SHA, and a branch name is not a build identity because it keeps
 * moving. A rejected value becomes "unknown" rather than being echoed back, so
 * a misconfigured variable cannot inject arbitrary text into the response.
 */
function cleanCommit(raw: unknown): string | null {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.length > MAX_COMMIT_LENGTH) return null;
    return COMMIT_PATTERN.test(trimmed) ? trimmed.toLowerCase() : null;
}

function cleanLabel(raw: unknown): string | null {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    // Labels are short by nature ("1.0.4", "render-2026-12-07"); the cap stops
    // an env value from turning the response into a blob.
    return trimmed.length > 64 ? trimmed.slice(0, 64) : trimmed;
}

/** Read `package.json`'s version without trusting the JSON shape. */
function packageVersion(): string {
    try {
        // Required lazily: a missing/invalid package.json must not stop the
        // server from booting just to report its own version.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const pkg = require("../../package.json") as { version?: unknown };
        return cleanLabel(pkg?.version) ?? "unknown";
    } catch {
        return "unknown";
    }
}

// Captured once, at module load, i.e. as close to process start as our code
// ever gets. Computing this per request would report the time of the *request*.
const STARTED_AT_MS = Date.now();

/**
 * Resolve the running build identity.
 *
 * Pure with respect to its argument so it can be unit tested without touching
 * `process.env`; the exported `getBuildInfo()` below is the request-facing
 * wrapper that supplies the real environment.
 */
export function resolveBuildInfo(
    env: Record<string, string | undefined> = process.env,
    now: number = Date.now(),
    startedAtMs: number = STARTED_AT_MS
): BuildInfo {
    const candidates: Array<[string, string | undefined]> = [
        ["RENDER_GIT_COMMIT", env.RENDER_GIT_COMMIT],
        ["GIT_COMMIT", env.GIT_COMMIT],
        ["COMMIT_SHA", env.COMMIT_SHA],
        ["SOURCE_VERSION", env.SOURCE_VERSION],
    ];

    let commit = "unknown";
    let commitSource = "none";
    for (const [name, raw] of candidates) {
        const cleaned = cleanCommit(raw);
        if (cleaned) {
            commit = cleaned;
            commitSource = name;
            break;
        }
    }

    const elapsedMs = Math.max(0, now - startedAtMs);

    return {
        commit,
        serviceVersion:
            cleanLabel(env.SERVICE_VERSION) ??
            cleanLabel(env.RENDER_SERVICE_NAME) ??
            "unknown",
        packageVersion: packageVersion(),
        commitSource,
        startedAt: new Date(startedAtMs).toISOString(),
        uptimeSeconds: Math.floor(elapsedMs / 1000),
        environment: cleanLabel(env.NODE_ENV) ?? "unknown",
    };
}

export function getBuildInfo(): BuildInfo {
    return resolveBuildInfo();
}
