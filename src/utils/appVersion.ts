import { Request } from "express";

/**
 * Best-effort client app version for a request.
 *
 * WHY THIS EXISTS: sync failures were previously indistinguishable by build.
 * A queue row reported "photos too large" told us nothing about which APK the
 * device was actually running, so a legacy-version artifact and a current-build
 * bug looked identical in the data. Recording the version alongside every sync
 * report makes each row permanently attributable to the build that produced it.
 *
 * OPTIONAL BY DESIGN: the fields are read from the `X-App-Version-Name` and
 * `X-App-Version-Code` headers (or, as a fallback, `appVersionName`/
 * `appVersionCode` in a JSON body). Installed builds that predate this change
 * send neither, so both values come back null and the caller stores null -
 * "unknown", never a guess. Callers must therefore treat null as a normal,
 * expected value and must not overwrite a previously-known version with null.
 */

export interface ClientAppVersion {
    name: string | null;
    code: number | null;
}

const NAME_HEADER = "x-app-version-name";
const CODE_HEADER = "x-app-version-code";

// Longest legitimate versionName is tiny ("1.0.4", "1.0.4-beta.2"); 32 chars
// is generous headroom and stops a client from writing an arbitrary blob.
const MAX_NAME_LENGTH = 32;

function cleanName(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.length > MAX_NAME_LENGTH) return trimmed.slice(0, MAX_NAME_LENGTH);
    return trimmed;
}

function cleanCode(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (typeof value === "number") {
        return Number.isSafeInteger(value) && value >= 0 ? value : null;
    }
    if (typeof value === "string") {
        const trimmed = value.trim();
        // Digits only: rejects "7 ", "1.0.4", "", "abc" and negative values
        // without silently coercing them into a misleading number.
        if (!/^\d+$/.test(trimmed)) return null;
        const parsed = Number(trimmed);
        return Number.isSafeInteger(parsed) ? parsed : null;
    }
    return null;
}

function headerValue(req: Request, name: string): unknown {
    const headers = (req.headers ?? {}) as Record<string, unknown>;
    const raw = headers[name];
    // Express types this as string | string[] | undefined; a repeated header
    // arrives as an array, in which case the first value is the one to keep.
    return Array.isArray(raw) ? raw[0] : raw;
}

export function getClientAppVersion(req: Request): ClientAppVersion {
    const body = (req.body ?? {}) as Record<string, unknown>;
    return {
        name: cleanName(headerValue(req, NAME_HEADER)) ?? cleanName(body.appVersionName),
        code: cleanCode(headerValue(req, CODE_HEADER)) ?? cleanCode(body.appVersionCode),
    };
}
