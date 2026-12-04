import axios from "axios";

/**
 * Google Geocoding proxy.
 *
 * Why this exists: the Flutter app used to call the Geocoding REST API
 * directly from the device with an embedded Google API key
 * (farm_map_widget.dart). That key had to ship inside libapp.so, where it is
 * trivially extractable, and **no API-key application restriction can protect
 * a REST call made from a phone** — Android package-name restrictions only
 * apply to the Maps SDK for Android, not to REST. The result was an
 * unrestricted, unlimited-billing key in every installed copy.
 *
 * The key now lives only in this server's environment and the device calls
 * this authenticated, rate-limited endpoint instead.
 *
 * Env:
 *   GOOGLE_GEOCODING_API_KEY   server-side key, restricted in Google Cloud to
 *                              the Geocoding API only (no app restriction -
 *                              see note below on IP restriction)
 *   GOOGLE_GEOCODING_API_URL   optional override, defaults to Google's
 *                              documented Geocoding endpoint (used by tests)
 *
 * Restricting this key: because the call originates from a Render dyno rather
 * than an end-user device, use an IP restriction against the egress addresses
 * of the Render service, plus an API restriction to Geocoding API. Never reuse
 * GOOGLE_MAPS_ANDROID_API_KEY here — that one is package-restricted to the
 * Android app and will be rejected for server-side use.
 */

export interface GeocodeResult {
    /** Human-readable, matching Google's own field name so the app's existing
     *  rendering and `result['formatted_address']` reads keep working. */
    formatted_address: string;
    geometry: {
        location: { lat: number; lng: number };
    };
    place_id?: string;
    types?: string[];
}

export interface GeocodeResponse {
    status: "OK" | "ZERO_RESULTS" | "OVER_QUERY_LIMIT" | "REQUEST_DENIED" | "INVALID_REQUEST" | "UNKNOWN_ERROR";
    results: GeocodeResult[];
}

/** Google returns at most 5 useful suggestions for an interactive typeahead. */
const MAX_RESULTS = 5;

/** Google Geocoding rejects/ignores very long or empty queries. */
const MIN_QUERY_LENGTH = 3;
const MAX_QUERY_LENGTH = 200;

/**
 * Bias results towards Liberia. LACRA only registers Liberian farms, so an
 * inspector typing "Bong" or "Ganta" should get the Liberian place, not a
 * same-named place elsewhere in the world.
 */
const LIBERIA_VIEWPORT = {
    // Roughly the Liberia bounding box, passed as "southwest|northeast".
    bounds: "4.2,-11.6|8.6,-7.3",
};

export class GeocodingService {
    private apiKey = process.env.GOOGLE_GEOCODING_API_KEY || "";
    private baseUrl =
        process.env.GOOGLE_GEOCODING_API_URL ||
        "https://maps.googleapis.com/maps/api/geocode/json";

    isConfigured(): boolean {
        return this.apiKey.trim().length > 0;
    }

    /**
     * Forward-geocode a free-text address/place query.
     *
     * Throws GeocodingConfigurationError when the server has no key, so the
     * controller can report a clear 503 instead of silently returning no
     * results (which would look like "this place does not exist" to the field
     * officer).
     */
    async geocode(query: string, regionBias = "lr"): Promise<GeocodeResponse> {
        if (!this.isConfigured()) {
            throw new GeocodingConfigurationError(
                "Server-side geocoding is not configured (GOOGLE_GEOCODING_API_KEY is unset).",
            );
        }

        const q = (query || "").trim();
        if (q.length < MIN_QUERY_LENGTH) {
            return { status: "ZERO_RESULTS", results: [] };
        }
        const bounded = q.slice(0, MAX_QUERY_LENGTH);

        const response = await axios.get(this.baseUrl, {
            params: {
                address: bounded,
                region: regionBias,
                bounds: LIBERIA_VIEWPORT.bounds,
                components: "country:LB",
                key: this.apiKey,
            },
            timeout: 8000,
        });

        const data = response.data || {};
        const rawResults: any[] = Array.isArray(data.results) ? data.results : [];

        const results: GeocodeResult[] = rawResults
            .filter((r) => {
                const loc = r?.geometry?.location;
                return (
                    loc &&
                    Number.isFinite(loc.lat) &&
                    Number.isFinite(loc.lng) &&
                    typeof r.formatted_address === "string"
                );
            })
            .slice(0, MAX_RESULTS)
            .map((r) => ({
                formatted_address: r.formatted_address,
                geometry: {
                    location: {
                        lat: Number(r.geometry.location.lat),
                        lng: Number(r.geometry.location.lng),
                    },
                },
                place_id: typeof r.place_id === "string" ? r.place_id : undefined,
                types: Array.isArray(r.types) ? r.types.slice(0, 5) : undefined,
            }));

        // IMPORTANT: never echo Google's raw status message back to the client
        // (it can contain query fragments). Only the coarse status is exposed.
        const status: GeocodeResponse["status"] = results.length > 0 ? "OK" : "ZERO_RESULTS";

        return { status, results };
    }
}

export class GeocodingConfigurationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "GeocodingConfigurationError";
    }
}
