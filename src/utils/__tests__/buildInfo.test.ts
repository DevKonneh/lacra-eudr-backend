import { resolveBuildInfo } from "../buildInfo";

/**
 * These tests cover the one thing the version endpoint must never do: lie.
 *
 * A build-identity endpoint is only useful if "unknown" means genuinely
 * unknown and a commit value means a real commit. If it echoed back whatever
 * was in the environment, or invented a value when none was present, it would
 * be worse than having no endpoint at all -- an operator would "confirm" a
 * deploy against a string that means nothing.
 */

const FULL_SHA = "e0f914a1b2c3d4e5f60718293a4b5c6d7e8f9012";
const OTHER_SHA = "1ce97cbabcdef0123456789abcdef0123456789a";

describe("resolveBuildInfo", () => {
    describe("commit resolution", () => {
        it("reads RENDER_GIT_COMMIT first, since that is the deployed truth", () => {
            const info = resolveBuildInfo({
                RENDER_GIT_COMMIT: FULL_SHA,
                GIT_COMMIT: OTHER_SHA,
            });
            expect(info.commit).toBe(FULL_SHA);
            expect(info.commitSource).toBe("RENDER_GIT_COMMIT");
        });

        it("falls back to GIT_COMMIT when Render does not supply a commit", () => {
            const info = resolveBuildInfo({ GIT_COMMIT: OTHER_SHA });
            expect(info.commit).toBe(OTHER_SHA);
            expect(info.commitSource).toBe("GIT_COMMIT");
        });

        it("falls back to COMMIT_SHA and SOURCE_VERSION after GIT_COMMIT", () => {
            expect(resolveBuildInfo({ COMMIT_SHA: OTHER_SHA })).toMatchObject({
                commit: OTHER_SHA,
                commitSource: "COMMIT_SHA",
            });
            expect(resolveBuildInfo({ SOURCE_VERSION: OTHER_SHA })).toMatchObject({
                commit: OTHER_SHA,
                commitSource: "SOURCE_VERSION",
            });
        });

        it("reports unknown, not a guess, when nothing is set (local dev)", () => {
            const info = resolveBuildInfo({});
            expect(info.commit).toBe("unknown");
            expect(info.commitSource).toBe("none");
        });

        it("does not invent a commit when every source is blank or non-hex", () => {
            const info = resolveBuildInfo({
                RENDER_GIT_COMMIT: "   ",
                GIT_COMMIT: "",
                COMMIT_SHA: "not-a-sha",
            });
            expect(info.commit).toBe("unknown");
            expect(info.commitSource).toBe("none");
        });

        it("skips a garbage high-priority value and uses a valid lower one", () => {
            // A broken RENDER_GIT_COMMIT must not mask a usable fallback.
            const info = resolveBuildInfo({
                RENDER_GIT_COMMIT: "refs/heads/main",
                GIT_COMMIT: OTHER_SHA,
            });
            expect(info.commit).toBe(OTHER_SHA);
            expect(info.commitSource).toBe("GIT_COMMIT");
        });

        it("lower-cases so the value compares cleanly against a pushed SHA", () => {
            expect(resolveBuildInfo({ RENDER_GIT_COMMIT: FULL_SHA.toUpperCase() }).commit).toBe(
                FULL_SHA
            );
        });

        it("accepts a short SHA, which is what a human usually pastes", () => {
            expect(resolveBuildInfo({ RENDER_GIT_COMMIT: "e0f914a" }).commit).toBe("e0f914a");
        });

        it("rejects a branch name, because a branch is not a build identity", () => {
            expect(resolveBuildInfo({ RENDER_GIT_COMMIT: "main" }).commit).toBe("unknown");
        });

        it("rejects values below the 7-char minimum", () => {
            expect(resolveBuildInfo({ RENDER_GIT_COMMIT: "e0f914" }).commit).toBe("unknown");
        });

        it("rejects an over-long value rather than echoing it back", () => {
            expect(resolveBuildInfo({ RENDER_GIT_COMMIT: "a".repeat(65) }).commit).toBe(
                "unknown"
            );
        });

        it("does not echo an injected string into the response", () => {
            const info = resolveBuildInfo({
                RENDER_GIT_COMMIT: "<script>alert(1)</script>",
            });
            expect(info.commit).toBe("unknown");
            expect(JSON.stringify(info)).not.toContain("script");
        });
    });

    describe("labels", () => {
        it("prefers SERVICE_VERSION over the Render service name", () => {
            const info = resolveBuildInfo({
                SERVICE_VERSION: "1.0.4",
                RENDER_SERVICE_NAME: "lacra-eudr-backend",
            });
            expect(info.serviceVersion).toBe("1.0.4");
        });

        it("uses RENDER_SERVICE_NAME when no explicit version is set", () => {
            expect(
                resolveBuildInfo({ RENDER_SERVICE_NAME: "lacra-eudr-backend" }).serviceVersion
            ).toBe("lacra-eudr-backend");
        });

        it("reports unknown when no version label exists", () => {
            expect(resolveBuildInfo({}).serviceVersion).toBe("unknown");
        });

        it("truncates an over-long label to keep the payload bounded", () => {
            const info = resolveBuildInfo({ SERVICE_VERSION: "v".repeat(200) });
            expect(info.serviceVersion).toHaveLength(64);
        });

        it("reports the environment from NODE_ENV", () => {
            expect(resolveBuildInfo({ NODE_ENV: "production" }).environment).toBe(
                "production"
            );
            expect(resolveBuildInfo({}).environment).toBe("unknown");
        });

        it("reads package.json's version so the build is attributable to a release", () => {
            const info = resolveBuildInfo({});
            expect(typeof info.packageVersion).toBe("string");
            expect(info.packageVersion.length).toBeGreaterThan(0);
        });
    });

    describe("process lifetime", () => {
        it("derives uptime from the passed clock, not from wall-clock time", () => {
            const started = 1_000_000;
            const info = resolveBuildInfo({}, started + 90_500, started);
            expect(info.uptimeSeconds).toBe(90);
            expect(info.startedAt).toBe(new Date(started).toISOString());
        });

        it("clamps a negative elapsed time to zero instead of reporting -N", () => {
            const info = resolveBuildInfo({}, 500, 1_000);
            expect(info.uptimeSeconds).toBe(0);
        });

        it("emits startedAt as an ISO-8601 UTC timestamp", () => {
            const info = resolveBuildInfo({}, 1_000_000, 1_000_000);
            expect(info.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        });
    });

    describe("shape", () => {
        it("returns exactly the documented keys and nothing environment-specific", () => {
            const info = resolveBuildInfo({
                RENDER_GIT_COMMIT: FULL_SHA,
                DATABASE_URL: "postgres://user:secret@host/db",
                JWT_SECRET: "hunter2-looking",
            });
            expect(Object.keys(info).sort()).toEqual(
                [
                    "commit",
                    "commitSource",
                    "environment",
                    "packageVersion",
                    "serviceVersion",
                    "startedAt",
                    "uptimeSeconds",
                ].sort()
            );
            // The single most important negative test in this file: the
            // public endpoint must never be able to leak a secret it happens
            // to share a process with.
            const body = JSON.stringify(info);
            expect(body).not.toContain("secret");
            expect(body).not.toContain("hunter2");
            expect(body).not.toContain("postgres://");
        });

        it("is JSON-serialisable (the endpoint sends it straight out)", () => {
            expect(() => JSON.stringify(resolveBuildInfo({}))).not.toThrow();
        });
    });
});
