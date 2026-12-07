/**
 * Shared email policy for every farmer-registration path.
 *
 * WHY THIS EXISTS
 * ---------------
 * A farmer's email is captured from an OPTIONAL, free-text box on both the
 * admin panel and the mobile app. Three separate backend endpoints create a
 * farmer (and sometimes a login account) from that form:
 *
 *   POST /auth/register-farmer      — admin wizard + mobile live submission
 *   POST /farmers                   — admin "register farmer" form
 *   POST /farmers/offline-sync      — mobile offline queue replay
 *
 * Each used to interpret the value differently, and none validated it. That
 * produced a real field failure: an inspector typed "none" into the optional
 * Email box, and because `user.email` is NOT NULL + UNIQUE the literal string
 * "none" was stored as a login identity. Every later registration that typed
 * the same word — an entirely reasonable thing to do when you have no address —
 * was rejected with "User already exists", rolled back, and the farm data was
 * discarded with it. A second account ("Kugbemai Town") had poisoned the same
 * column the same way.
 *
 * THE RULE, APPLIED IDENTICALLY EVERYWHERE
 * ----------------------------------------
 * A value is an email only if it actually looks like one. Anything else — a
 * placeholder word, a town name, a stray "-" — is NOT an identity and is
 * treated exactly as though the box had been left blank. Each caller then keeps
 * its existing blank-email behaviour, so this change adds no new accounts and
 * removes no existing ones:
 *
 *   - `/auth/register-farmer` already mints a generated @lacra.temp login for a
 *     blank email, so a placeholder now mints one too (instead of reserving the
 *     placeholder forever).
 *   - `/farmers` and `/farmers/offline-sync` already create NO login account for
 *     a blank email, so a placeholder now creates none either.
 *
 * WHY THE STORED VALUE KEEPS ITS CASE
 * -----------------------------------
 * Login does an exact-match lookup on `user.email` (no LOWER(), no TRIM()), and
 * the register already holds mixed-case and unusual addresses. Lower-casing
 * here would lock those accounts out. Only surrounding whitespace is removed,
 * which cannot change which row a login resolves to.
 */

/**
 * Deliberately permissive: one non-space run, '@', a dot-containing domain.
 * The goal is to separate a real address from prose/placeholders, not to
 * implement RFC 5322 — an over-strict pattern would reject legitimate
 * addresses that already exist in the register.
 */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface FarmerEmailResolution {
    /** Real address to store on Farmer.email; undefined when none was given. */
    contactEmail?: string;
    /**
     * Address to use for the login account. Equals `contactEmail` for a real
     * address, otherwise a freshly generated unique @lacra.temp address.
     */
    loginEmail: string;
    /** True when `loginEmail` was generated rather than supplied. */
    generated: boolean;
    /** The non-address value that was ignored, when there was one. */
    discarded?: string;
}

/** True only for something that actually looks like an email address. */
export function isRealEmail(value: unknown): boolean {
    return typeof value === "string" && EMAIL_PATTERN.test(value.trim());
}

/**
 * Returns the trimmed address when it is real, otherwise undefined.
 * Use this for any field that is purely a contact detail.
 */
export function normaliseEmail(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return EMAIL_PATTERN.test(trimmed) ? trimmed : undefined;
}

/**
 * Generates a login address for a farmer who supplied no usable email.
 * Same shape as the address this codebase has always generated for a blank
 * email, so existing tooling that recognises `farmer_<ms>_<rand>@lacra.temp`
 * keeps working.
 */
export function generateTempEmail(): string {
    const random = Math.random().toString(36).substring(2, 10);
    return `farmer_${Date.now()}_${random}@lacra.temp`;
}

/**
 * The single decision every registration path must make: is this a real
 * address, and if not, what should the login use instead?
 */
export function resolveFarmerEmail(raw: unknown): FarmerEmailResolution {
    const real = normaliseEmail(raw);
    if (real) {
        return { contactEmail: real, loginEmail: real, generated: false };
    }

    const discarded =
        typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;

    return {
        contactEmail: undefined,
        loginEmail: generateTempEmail(),
        generated: true,
        discarded,
    };
}
