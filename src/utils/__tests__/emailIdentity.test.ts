import {
    isRealEmail,
    normaliseEmail,
    generateTempEmail,
    resolveFarmerEmail,
} from "../emailIdentity";

/**
 * Email policy for farmer registration — behavioural tests.
 *
 * WHY THIS SUITE EXISTS
 * ---------------------
 * A farmer's email comes from an OPTIONAL free-text box, and the backend turns
 * it into a login account whose `user.email` column is NOT NULL + UNIQUE. That
 * combination produced a live field failure: an inspector typed "none" into the
 * optional Email box, so the literal word "none" became a login identity. Every
 * later registration that typed the same word — a perfectly reasonable thing to
 * do when you have no address — was rejected with "User already exists", the
 * transaction was rolled back, and the captured farm data was destroyed with it.
 * A second account ("Kugbemai Town") had poisoned the same column the same way.
 *
 * The rule that prevents it is: a value is an identity only if it looks like an
 * email address. These tests pin that rule, and pin the two properties that
 * matter most for not breaking anything already in the register:
 *
 *   1. A non-address is treated as BLANK — never as a reserved identity.
 *   2. A real address keeps its ORIGINAL CASE, because login does an exact-match
 *      lookup and the register already holds mixed-case addresses. Lower-casing
 *      would lock those accounts out.
 */

describe("isRealEmail", () => {
    it.each([
        "a@b.c",
        "real@example.com",
        "allenbrowne3@gmail.com",
        "mtjarbah@mail.com",
        "kwasi@lacra.gov.lr",
        "first.last+tag@sub.domain.org",
        "ALLEN@GMAIL.COM",
        "  padded@example.com  ",
    ])("accepts a genuine address: %s", (value) => {
        expect(isRealEmail(value)).toBe(true);
    });

    it.each([
        ["none"],
        ["NONE"],
        ["None"],
        [" none "],
        ["Kugbemai Town"],
        ["n/a"],
        ["nil"],
        ["-"],
        ["@"],
        ["a@b"],
        ["a@b."],
        ["@b.com"],
        ["a b@c.com"],
        ["Barmu .M Zulu@lacra.gov.lr"],
        ["Joseph Jarbah878@.gemail.com"],
        ["no email"],
        [""],
        ["   "],
    ])("rejects a non-address: %s", (value) => {
        expect(isRealEmail(value)).toBe(false);
    });

    it("rejects non-string input without throwing", () => {
        expect(isRealEmail(undefined)).toBe(false);
        expect(isRealEmail(null)).toBe(false);
        expect(isRealEmail(0)).toBe(false);
        expect(isRealEmail({})).toBe(false);
    });
});

describe("normaliseEmail", () => {
    it("returns the trimmed address for a real address", () => {
        expect(normaliseEmail("  real@example.com  ")).toBe("real@example.com");
    });

    it("preserves case so an existing mixed-case login still resolves", () => {
        // Login does an exact-match lookup on user.email; lower-casing here
        // would make accounts stored with capitals unreachable.
        expect(normaliseEmail("ALLEN@GMAIL.COM")).toBe("ALLEN@GMAIL.COM");
        expect(normaliseEmail("Barmu.Zulu@lacra.gov.lr")).toBe("Barmu.Zulu@lacra.gov.lr");
    });

    it("collapses a placeholder to undefined, never to the placeholder text", () => {
        expect(normaliseEmail("none")).toBeUndefined();
        expect(normaliseEmail("Kugbemai Town")).toBeUndefined();
        expect(normaliseEmail("")).toBeUndefined();
        expect(normaliseEmail(undefined)).toBeUndefined();
    });
});

describe("generateTempEmail", () => {
    it("matches the shape this codebase has always generated", () => {
        // Existing tooling recognises farmer_<ms>_<rand>@lacra.temp, so a
        // placeholder must not invent a different format.
        expect(generateTempEmail()).toMatch(/^farmer_\d+_[a-z0-9]+@lacra\.temp$/);
    });

    it("never returns the same address twice", () => {
        const seen = new Set(
            Array.from({ length: 200 }, () => generateTempEmail())
        );
        expect(seen.size).toBe(200);
    });
});

describe("resolveFarmerEmail", () => {
    it("treats a placeholder as blank and generates a login address", () => {
        const r = resolveFarmerEmail("none");

        // The whole point: "none" must NOT become an identity.
        expect(r.contactEmail).toBeUndefined();
        expect(r.generated).toBe(true);
        expect(r.loginEmail).toMatch(/@lacra\.temp$/);
        expect(r.loginEmail).not.toBe("none");

        // ...but it is reported, so the discarded value is auditable rather
        // than silently vanishing.
        expect(r.discarded).toBe("none");
    });

    it("does not reserve any placeholder for the next inspector who types it", () => {
        // This is the field failure, modelled directly: two different farmers
        // both leave the optional box as "none". Under the old behaviour the
        // second was rejected as a duplicate user. Now each gets its own
        // generated identity and neither stores "none".
        const first = resolveFarmerEmail("none");
        const second = resolveFarmerEmail("none");

        expect(first.contactEmail).toBeUndefined();
        expect(second.contactEmail).toBeUndefined();
        expect(first.loginEmail).not.toBe(second.loginEmail);
        expect([first.loginEmail, second.loginEmail]).not.toContain("none");
    });

    it("uses a real address unchanged for both contact and login", () => {
        const r = resolveFarmerEmail(" real@example.com ");

        expect(r.contactEmail).toBe("real@example.com");
        expect(r.loginEmail).toBe("real@example.com");
        expect(r.generated).toBe(false);
        expect(r.discarded).toBeUndefined();
    });

    it("treats an absent email exactly like a blank one", () => {
        for (const value of [undefined, null, "", "   "]) {
            const r = resolveFarmerEmail(value);
            expect(r.contactEmail).toBeUndefined();
            expect(r.generated).toBe(true);
            expect(r.loginEmail).toMatch(/^farmer_\d+_[a-z0-9]+@lacra\.temp$/);
            // Nothing was discarded because nothing was typed.
            expect(r.discarded).toBeUndefined();
        }
    });

    it("records the discarded value so a bad input is traceable", () => {
        expect(resolveFarmerEmail("Kugbemai Town").discarded).toBe("Kugbemai Town");
        expect(resolveFarmerEmail("  n/a  ").discarded).toBe("n/a");
    });
});
