import { Request, Response } from "express";
import { AppDataSource } from "../data-source";
import { User, UserRole, UserStatus } from "../entities/User";
import { Farmer } from "../entities/Farmer";
import { Farm } from "../entities/Farm";
import { Plot } from "../entities/Plot";
import { FarmDocument, DocumentStatus, DocumentType } from "../entities/FarmDocument";
import { buildPlotsForFarm, deriveLegacyCropType, CommodityInput } from "../services/CommodityService";
import { CommodityRole, CroppingSystem } from "../entities/PlotCommodity";
import { validateAndAnnotateFarm, assertGeometryNotBlocking } from "../services/FarmGeometryHelper";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { JWT_SECRET } from "../middleware/auth.middleware";
import { EmailService } from "../services/EmailService";
import { successResponse, errorResponse } from "../utils/response";
import { uploadFileToCloudinary, uploadFilesToCloudinary } from "../utils/cloudUpload";
import { getGeoIdService, GeoIdService } from "../services/GeoIdService";
import { UserAuditLog, UserAuditAction } from "../entities/UserAuditLog";
import { SignInAttempt, SignInOutcome } from "../entities/SignInAttempt";
import { detectPlatform } from "../utils/platformDetector";
import { recordFarmCaptureFieldEvent } from "../services/FieldEventService";
import { GeometrySource, classifySubmittedGeometry, annotateGeometryProvenance } from "../services/GeometryProvenance";
import { resolveFarmerEmail } from "../utils/emailIdentity";
import { enqueueAssessmentSafely } from "../services/AssessmentQueueService";

export class AuthController {
    private userRepository = AppDataSource.getRepository(User);
    private emailService = new EmailService();
    private userAuditLogRepository = AppDataSource.getRepository(UserAuditLog);
    private signInAttemptRepository = AppDataSource.getRepository(SignInAttempt);

    // Best-effort: records one row to SignInAttempt. Never throws - a
    // logging failure must never block or fail an actual login/login
    // rejection, matching the existing best-effort pattern already used
    // for the UserAuditLog LOGIN write below.
    private async recordSignInAttempt(params: {
        userId: string | null;
        outcome: SignInOutcome;
        reason: string | null;
        platform: string | null;
    }) {
        try {
            await this.signInAttemptRepository.save(
                this.signInAttemptRepository.create({
                    userId: params.userId,
                    outcome: params.outcome,
                    reason: params.reason,
                    platform: params.platform,
                })
            );
        } catch (logError) {
            console.error("Failed to record sign-in attempt", logError);
        }
    }

    async register(req: Request, res: Response) {
        try {
            const { email, password, role, name } = req.body;

            const existingUser = await this.userRepository.findOneBy({ email });
            if (existingUser) {
                return errorResponse(res, "User already exists", [], 400);
            }

            const hashedPassword = await bcrypt.hash(password, 10);
            const user = this.userRepository.create({
                email,
                password: hashedPassword,
                role: role || UserRole.INSPECTOR,
                name
            });

            await this.userRepository.save(user);
            return successResponse(res, { userId: user.id }, "User registered successfully", 201);
        } catch (error: any) {
            console.error("Register Error", error);
            return errorResponse(res, "Error registering user", [error.message], 500);
        }
    }

    async login(req: Request, res: Response) {
        try {
            const { email, password, platform: explicitPlatform } = req.body;
            const platform = detectPlatform(explicitPlatform, req.headers["user-agent"]);

            const user = await this.userRepository.findOne({
                where: { email },
                relations: ["assignedRole"]
            });
            if (!user) {
                // Unknown email: per the explicit privacy requirement, the
                // raw email string typed is NEVER stored here (no userId to
                // link it to, and we don't want a permanent record of
                // whatever a stranger/typo typed).
                await this.recordSignInAttempt({
                    userId: null,
                    outcome: SignInOutcome.FAILED,
                    reason: "No account found for this email",
                    platform,
                });
                return errorResponse(res, "Invalid credentials", [], 401);
            }

            if (user.status !== UserStatus.ACTIVE) {
                // Account exists but cannot sign in right now (PENDING /
                // SUSPENDED / REJECTED) - this is the "blocked" outcome,
                // distinct from a wrong password.
                await this.recordSignInAttempt({
                    userId: user.id,
                    outcome: SignInOutcome.BLOCKED,
                    reason: `Account is ${user.status}`,
                    platform,
                });
                return errorResponse(res, `Account is ${user.status}. Please contact support.`, [], 403);
            }

            const isMatch = await bcrypt.compare(password, user.password);
            if (!isMatch) {
                await this.recordSignInAttempt({
                    userId: user.id,
                    outcome: SignInOutcome.FAILED,
                    reason: "Incorrect password",
                    platform,
                });
                return errorResponse(res, "Invalid credentials", [], 401);
            }

            // Record this login so the User Management screen can show
            // "last active" instead of every account looking identical.
            // Best-effort: never let a logging hiccup block a successful
            // login.
            user.lastLoginAt = new Date();
            try {
                await this.userRepository.save(user);
                await this.userAuditLogRepository.save(
                    this.userAuditLogRepository.create({
                        userId: user.id,
                        action: UserAuditAction.LOGIN,
                        previousValue: null,
                        newValue: null,
                        performedByUserId: user.id,
                        performedByName: user.name,
                        notes: null,
                    })
                );
            } catch (logError) {
                console.error("Failed to record login timestamp/audit log", logError);
            }
            await this.recordSignInAttempt({
                userId: user.id,
                outcome: SignInOutcome.SUCCESS,
                reason: null,
                platform,
            });

            const permissions = user.assignedRole?.permissions || [];

            const token = jwt.sign(
                { id: user.id, email: user.email, role: user.role, name: user.name },
                JWT_SECRET,
                { expiresIn: "24h" }
            );

            return successResponse(res, {
                token,
                user: {
                    id: user.id,
                    email: user.email,
                    role: user.role,
                    name: user.name,
                    permissions
                }
            }, "Login successful");
        } catch (error: any) {
            console.error("Login Error", error);
            return errorResponse(res, "Error logging in", [error.message], 500);
        }
    }



    async forgotPassword(req: Request, res: Response) {
        try {
            const { email } = req.body;
            if (!email) return errorResponse(res, "Email is required", [], 400);

            const user = await this.userRepository.findOneBy({ email });
            if (!user) {
                // Return success even if user not found to prevent enumeration
                return successResponse(res, null, "If account exists, code sent.");
            }

            // Generate 6 digit code
            const code = Math.floor(100000 + Math.random() * 900000).toString();

            // Set expiration (15 mins)
            const expires = new Date();
            expires.setMinutes(expires.getMinutes() + 15);

            user.verificationCode = code;
            user.verificationCodeExpires = expires;
            await this.userRepository.save(user);

            // Send Email. The result is checked (not just awaited and
            // discarded) so a real SMTP failure is reported back to the
            // caller instead of the API claiming "Verification code sent"
            // when nothing was actually emailed — this previously masked a
            // production bug where the email silently failed every time
            // (see EmailService's port-465 TLS fix) while the mobile app
            // showed a generic success message with no code ever arriving.
            const emailResult = await this.emailService.sendVerificationEmail(email, code);
            if (emailResult.mocked) {
                // SMTP isn't configured at all in this environment. Still
                // logged server-side only (never exposed to the caller, to
                // avoid account enumeration) — see emailResult.mocked's
                // doc comment on EmailService.sendVerificationEmail.
                console.warn(`[AuthController.forgotPassword] SMTP not configured — verification code for ${email} was NOT emailed, only logged.`);
            } else if (!emailResult.delivered) {
                console.error(`[AuthController.forgotPassword] SMTP send FAILED for ${email}.`);
                return errorResponse(res, "Unable to send verification code right now. Please try again in a few minutes.", [], 502);
            }

            return successResponse(res, null, "Verification code sent.");
        } catch (error: any) {
            console.error("Forgot Password Error", error);
            return errorResponse(res, "Error sending code", [error.message], 500);
        }
    }

    /// Change password for the currently authenticated user (requires
    /// knowing the current password first — different from
    /// forgotPassword/resetPassword, which is for users who are LOCKED OUT
    /// and reset via an emailed verification code instead). Used by the
    /// mobile app's in-app Profile screen so inspectors can update their
    /// own password without going through email.
    async changePassword(req: Request, res: Response) {
        try {
            const userId = (req as any).user?.id;
            if (!userId) return errorResponse(res, "Unauthorized", [], 401);

            const { currentPassword, newPassword } = req.body;
            if (!currentPassword || !newPassword) {
                return errorResponse(res, "Current and new password are required", [], 400);
            }
            if (String(newPassword).length < 6) {
                return errorResponse(res, "New password must be at least 6 characters", [], 400);
            }

            const user = await this.userRepository.findOneBy({ id: userId });
            if (!user) return errorResponse(res, "User not found", [], 404);

            const isMatch = await bcrypt.compare(currentPassword, user.password);
            if (!isMatch) {
                return errorResponse(res, "Current password is incorrect", [], 401);
            }

            user.password = await bcrypt.hash(newPassword, 10);
            await this.userRepository.save(user);

            return successResponse(res, null, "Password updated successfully");
        } catch (error: any) {
            console.error("Change Password Error", error);
            return errorResponse(res, "Error updating password", [error.message], 500);
        }
    }

    async resetPassword(req: Request, res: Response) {
        try {
            const { email, verificationCode, newPassword } = req.body;
            if (!email || !verificationCode || !newPassword) {
                return errorResponse(res, "Missing fields", [], 400);
            }

            const user = await this.userRepository.findOneBy({ email });
            if (!user) {
                return errorResponse(res, "Invalid request", [], 400);
            }

            // Check Code
            if (user.verificationCode !== verificationCode) {
                return errorResponse(res, "Invalid verification code", [], 400);
            }

            // Check Expiration
            if (!user.verificationCodeExpires || user.verificationCodeExpires < new Date()) {
                return errorResponse(res, "Verification code expired", [], 400);
            }

            // Update Password
            const hashedPassword = await bcrypt.hash(newPassword, 10);
            user.password = hashedPassword;

            // Clear Code
            user.verificationCode = null as any;
            user.verificationCodeExpires = null as any;

            await this.userRepository.save(user);

            return successResponse(res, null, "Password reset successfully. You can now login.");
        } catch (error: any) {
            console.error("Reset Password Error", error);
            return errorResponse(res, "Error resetting password", [error.message], 500);
        }
    }

    async registerFarmer(req: Request, res: Response) {
        try {
            const body = req.body;

            // Real, reliable identity of whoever is authenticated and making
            // this request (from the verified JWT, not a free-text form
            // field) — used for per-inspector data scoping in
            // FarmerController.getAll(). Without this, every farmer
            // registered from the mobile app ends up with a NULL
            // registeredByUserId, which getAll()'s legacy-data fallback
            // treats as visible to every inspector (this was the root cause
            // of inspectors seeing each other's newly-registered farmers).
            const requester = (req as any).user;
            const registeredByUserId: string | undefined = requester?.id;

            // Parse farms if it's a string (since multipart sends it as string)
            let farmsData = body.farms;
            if (typeof farmsData === 'string') {
                try {
                    farmsData = JSON.parse(farmsData);
                } catch (e) {
                    console.error("Error parsing farms JSON", e);
                    farmsData = [];
                }
            }

            const {
                // Personal
                fullName,
                gender,
                dob,
                phone, // maps to phoneNumber
                nationality,
                // County the farmer originally comes from (place of
                // origin), distinct from `county` below (where they are
                // being registered/currently live).
                countyOfOrigin,
                nationalId,
                idType,
                idTypeOther,
                otherId,
                // Cooperative / Enumerator (EUDR traceability - who registered this
                // farmer, and any producer-group affiliation)
                cooperativeName,
                cooperativeId,
                cooperativeSource,
                enumeratorId,
                // Stable client-generated id from the mobile offline sync
                // queue (Flutter PendingSyncItem.id) - used below to detect
                // and short-circuit duplicate sync submissions of the same
                // locally-created record (task spec section 13).
                clientRecordId,
                // Location (where the farmer currently lives/is being
                // registered)
                county,
                district,
                community,
                // Free-text residential address (house description/street)
                // - separate from the GPS coordinate pair (lat/lng) and
                // from `directions` (how to find the place).
                address,
                inspectorName,
                lat,
                lng,
                directions,
                // Farm's own GPS reference point - deliberately distinct
                // from the farmer's lat/lng above, which is the farmer's
                // RESIDENCE and may be captured nowhere near the farm.
                farmLat,
                farmLng,
                // Timestamp the farm's own GPS point (farmLat/farmLng) was
                // actually captured on-device - distinct from "now" (when
                // this request reaches the server), so Monitoring's field
                // events always use the real capture time, never a
                // delayed-upload server-receipt time.
                gpsCapturedAt,
                // Farm
                farmName,
                crop,
                ownership,
                regStatus,
                farmSizeManual,
                farmUnitManual,
                farmNotes,
                // EUDR due-diligence farm attributes (parity with admin panel's
                // RegisterFarmer.tsx "farms" array fields)
                numberOfTrees,
                yearsInCultivation,
                harvestSeason,
                averageYield,
                buyers,
                useChemicals,
                extensionServices,
                farmAddress,
                // Mapping
                boundaryJson,
                areaHa,
                areaAc,
                gpsAccuracyM,
                // Misc
                consent,
                email // still needed for User account
            } = body;
            // Note: EUDR 4+ point boundary evidence (per-point geotagged photos) is
            // NOT handled inline here. It is attached via a follow-up call to
            // PUT /farms/:id/boundary-evidence once this registration call returns
            // the created farm's id (see `createdFarmIds` in the success response
            // below). This keeps the point/photo-matching logic in one place
            // (FarmController.addBoundaryEvidence) instead of duplicating it inside
            // this already-complex transactional flow.

            // Handle files — uploaded to Cloudinary (not local disk) so they
            // survive Render restarts/redeploys. getFile() finds the Multer
            // in-memory file object by fieldname; actual upload happens
            // below via uploadFileToCloudinary/uploadFilesToCloudinary.
            const files = (req as any).files as Express.Multer.File[];
            const getFile = (fieldname: string) => files?.find(f => f.fieldname === fieldname);

            // Idempotency guard for offline-first sync (task spec section
            // 13: "Prevent Duplicate Sync"). The mobile app sends the same
            // clientRecordId on every retry of a given local record. If a
            // Farmer already exists with this clientRecordId, this is a
            // repeat submission (e.g. the client never received the first
            // success response over a flaky connection) - short-circuit
            // with the ALREADY-CREATED farmer instead of inserting a
            // second row, so retries are always safe.
            if (clientRecordId) {
                const existingByClientId = await AppDataSource.getRepository(Farmer).findOne({
                    where: { clientRecordId },
                    relations: ["farms"],
                });
                if (existingByClientId) {
                    // Recovery pass: same reasoning as FarmerController.
                    // offlineSync()'s equivalent idempotency guard - a
                    // previous attempt already saved the farmer+farms, but
                    // this retry is another chance to write any FieldEvent
                    // that failed to record last time. Matches farmsData[]
                    // entries by name (array-based registration) or falls
                    // back to the single flat farmName field.
                    const retryFarmsData = Array.isArray(farmsData) && farmsData.length > 0
                        ? farmsData
                        : (body.farmName ? [{ name: body.farmName, farmLat: body.farmLat, farmLng: body.farmLng, gpsAccuracyM: body.gpsAccuracyM, gpsCapturedAt: body.gpsCapturedAt }] : []);
                    for (const savedFarm of existingByClientId.farms || []) {
                        const match = retryFarmsData.find((f: any) => f.name === savedFarm.name);
                        if (!match) continue;
                        await recordFarmCaptureFieldEvent({
                            farmId: savedFarm.id,
                            enumeratorId: registeredByUserId,
                            latitude: savedFarm.farmLatitude,
                            longitude: savedFarm.farmLongitude,
                            gpsAccuracyM: match.gpsAccuracyM !== undefined ? parseFloat(match.gpsAccuracyM) : null,
                            capturedAt: match.gpsCapturedAt ? new Date(match.gpsCapturedAt) : undefined,
                        });
                    }
                    return successResponse(
                        res,
                        { ...existingByClientId, createdFarmIds: (existingByClientId.farms || []).map(f => f.id) },
                        "Farmer already synced (duplicate submission ignored)",
                        200
                    );
                }
            }

            // Email policy for this registration (see utils/emailIdentity).
            // A value that is not actually an email address is NOT an identity:
            // it is treated as though the optional box were left blank, so the
            // login uses a generated address and the placeholder can never
            // reserve itself in the unique `user.email` column. Without this,
            // typing "none" once permanently rejected every later farmer who
            // typed "none", rolling back their farm data with the rejection.
            const emailResolution = resolveFarmerEmail(email);
            if (emailResolution.discarded) {
                console.warn(
                    `[register-farmer] Ignoring non-email placeholder as contact email: ${JSON.stringify(emailResolution.discarded)}`
                );
            }

            const queryRunner = AppDataSource.createQueryRunner();
            await queryRunner.connect();
            await queryRunner.startTransaction();

            try {
                // Determine email to use for the login account
                const userEmail = emailResolution.loginEmail;
                if (!emailResolution.generated) {
                    // Only a REAL address can legitimately collide with an
                    // existing account, so only then is a conflict fatal.
                    const existingUser = await queryRunner.manager.findOne(User, { where: { email: userEmail } });
                    if (existingUser) {
                        await queryRunner.rollbackTransaction();
                        return errorResponse(res, "User already exists", [], 400);
                    }
                }

                // Create User (Generate random password if none provided, since this is inspector-led)
                const generatedPassword = Math.random().toString(36).slice(-8);
                const hashedPassword = await bcrypt.hash(generatedPassword, 10);

                const user = new User();
                user.email = userEmail;
                user.password = hashedPassword;
                user.role = UserRole.FARMER;
                user.name = fullName;
                user.status = UserStatus.PENDING;
                await queryRunner.manager.save(user);

                // Create Farmer
                const farmer = new Farmer();
                // Split name
                const names = (fullName || "").split(' ');
                farmer.firstName = names[0] || "";
                farmer.lastName = names.slice(1).join(' ') || "";

                // IMPORTANT: email is an OPTIONAL field on the mobile registration
                // form. When left blank, the Flutter client sends an empty string
                // '' (not omitted/null) — see FarmerRegistrationModel.toJson().
                // The Farmer.email column is `nullable: true, unique: true`, and
                // Postgres unique indexes treat '' as a real, comparable value
                // (unlike NULL, where multiple NULLs are always allowed). Storing
                // '' here caused every subsequent farmer with a blank email to
                // collide against the first one that used it, permanently
                // blocking sync for those farmers with "Duplicate entry: email
                // already exists." Only store a real value; otherwise leave the
                // column undefined/NULL so multiple blank-email farmers can coexist.
                //
                // `emailResolution.contactEmail` extends that same rule to
                // non-address placeholders ("none", a town name): they are never
                // stored as a contact email, because they are not one. The login
                // account keeps using its generated address (userEmail above).
                farmer.email = emailResolution.contactEmail;
                farmer.phoneNumber = phone;
                farmer.gender = gender;
                farmer.dob = dob ? new Date(dob) : new Date(); // Handle valid date parsing
                farmer.nationality = nationality;
                farmer.countyOfOrigin = countyOfOrigin;
                farmer.nationalId = nationalId;
                farmer.idType = idType;
                farmer.idTypeOther = idTypeOther;
                farmer.otherId = otherId;
                farmer.district = district;
                farmer.community = community;
                farmer.address = address;

                // `region` doubles as the farmer's CURRENT county (where
                // they are being registered/live now) - kept separate from
                // countyOfOrigin above (where they originally come from).
                farmer.region = county;

                farmer.enumeratorName = inspectorName;
                farmer.enumeratorId = enumeratorId;
                farmer.cooperativeName = cooperativeName;
                farmer.cooperativeId = cooperativeId;
                farmer.cooperativeSource = cooperativeSource;
                farmer.directions = directions;
                farmer.latitude = lat;
                farmer.longitude = lng;
                farmer.consent = consent === 'true' || consent === true;
                farmer.registeredByUserId = registeredByUserId as any;
                // Undefined (not empty string) when the client didn't send
                // one, so the column's `unique: true` constraint never
                // sees multiple rows colliding on '' the way Farmer.email
                // once did (see the farmer.email assignment above).
                farmer.clientRecordId = clientRecordId && String(clientRecordId).trim() !== ''
                    ? clientRecordId
                    : undefined as any;

                // Map Files — upload each to Cloudinary and store the
                // permanent secure_url (undefined if that field wasn't sent).
                const farmerPhotoFile = getFile('farmerPhoto');
                const idPhotoFile = getFile('idPhoto') || getFile('nationalId');
                const farmSelfieFile = getFile('farmSelfie');
                const signatureFile = getFile('signature');

                if (farmerPhotoFile) farmer.profilePhoto = await uploadFileToCloudinary(farmerPhotoFile);
                if (idPhotoFile) farmer.idPhoto = await uploadFileToCloudinary(idPhotoFile);
                if (farmSelfieFile) farmer.farmSelfie = await uploadFileToCloudinary(farmSelfieFile);
                if (signatureFile) farmer.signature = await uploadFileToCloudinary(signatureFile);

                farmer.user = user;

                await queryRunner.manager.save(Farmer, farmer);

                // Generate a human-readable Farmer ID (LACRA-XXXXXXXX) now that we have a
                // real database id to derive it from. Without this step, farmer.farmerId stays
                // NULL forever and the admin panel's Farmers Directory shows "N/A" under every
                // single farmer's name - this is the mobile-app registration path (used by the
                // Flutter inspector app), which was missing the same logic already present in
                // FarmerController.ts's web-form registration path.
                //
                // NOTE: farmer.qrCode (the ID-card QR) is intentionally NOT generated here
                // anymore - it's generated further below, AFTER every farm created in this
                // request has had a chance to mint its GeoID, so the embedded GeoJSON
                // FeatureCollection's Features carry real geoId values instead of null (see
                // the "Mint a GeoID + farm QR" block below, mirroring FarmerController.create()).
                const shortId = farmer.id.split('-')[0].toUpperCase();
                farmer.farmerId = `LACRA-${shortId}`;
                await queryRunner.manager.save(Farmer, farmer);

                // Track created farm ids so the caller can follow up with
                // PUT /farms/:id/boundary-evidence (per-point geotagged photos)
                const createdFarmIds: string[] = [];
                // Also keep the actual saved Farm entities (both branches below)
                // so we can mint a GeoID + farm QR for each one once farm
                // creation finishes, mirroring FarmerController.create()'s
                // equivalent GeoID-minting block.
                const createdFarms: Farm[] = [];

                // Create Farm if details provided
                if (farmsData && Array.isArray(farmsData) && farmsData.length > 0) {
                    // If farmsData passed via JSON string (advanced frontend)
                    for (let i = 0; i < farmsData.length; i++) {
                        const f = farmsData[i];
                        const farm = new Farm();
                        farm.name = f.name;
                        farm.location = f.location;
                        farm.totalAreaHa = f.totalAreaHa ? parseFloat(f.totalAreaHa) : 0;
                        farm.ownershipType = f.ownershipType;
                        farm.farmRegistrationStatus = f.farmRegistrationStatus;
                        farm.numberOfTrees = f.numberOfTrees ? parseInt(f.numberOfTrees) : 0;
                        farm.yearsInCultivation = f.yearsInCultivation ? parseInt(f.yearsInCultivation) : 0;
                        farm.harvestSeason = f.harvestSeason;
                        farm.averageYield = f.averageYield;
                        farm.buyers = f.buyers;
                        farm.useChemicals = f.useChemicals === 'true' || f.useChemicals === true;
                        farm.extensionServices = f.extensionServices === 'true' || f.extensionServices === true;
                        farm.farmAddress = f.farmAddress;
                        if (f.farmLat !== undefined && f.farmLat !== null && f.farmLat !== '') {
                            farm.farmLatitude = parseFloat(f.farmLat);
                        }
                        if (f.farmLng !== undefined && f.farmLng !== null && f.farmLng !== '') {
                            farm.farmLongitude = parseFloat(f.farmLng);
                        }
                        // Handle farm photos for first farm
                        if (i === 0) {
                            const farmPhotos = files?.filter(file => file.fieldname === 'farmPhotos[]' || file.fieldname === 'farmPhotos');
                            if (farmPhotos && farmPhotos.length > 0) {
                                farm.farmPhotos = await uploadFilesToCloudinary(farmPhotos);
                            }
                        }
                        farm.farmer = farmer;

                        // GPS polygon / farm-area geometry validation — same
                        // gate as the admin-panel entry points (FarmController,
                        // FarmerController). Invalid geometry rolls back the
                        // whole registration transaction; valid-but-suspicious
                        // geometry is allowed through as "Needs Review".
                        const geometryResult = await validateAndAnnotateFarm(farm, {
                            gpsAccuracyM: f.gpsAccuracyM !== undefined ? parseFloat(f.gpsAccuracyM) : null,
                        });
                        assertGeometryNotBlocking(geometryResult);

                        const savedFarm = await queryRunner.manager.save(Farm, farm);
                        createdFarmIds.push(savedFarm.id);
                        createdFarms.push(savedFarm);

                        // Monitoring: "Last reported location" - GPS captured
                        // at farm record capture, for the mobile app's LIVE
                        // (online, multipart) farmer+farms registration path.
                        // registeredByUserId comes from the authenticated JWT
                        // (never a client-supplied field) - this endpoint is
                        // the mobile enumerator's primary field-registration
                        // flow, so no additional role check is applied here
                        // (unlike the admin-panel web path in
                        // FarmerController.create()). Uses this farm's own
                        // client-supplied capture timestamp (if sent) so a
                        // delayed/retried request can never look more recent
                        // than it actually was.
                        await recordFarmCaptureFieldEvent({
                            farmId: savedFarm.id,
                            enumeratorId: registeredByUserId,
                            latitude: savedFarm.farmLatitude,
                            longitude: savedFarm.farmLongitude,
                            gpsAccuracyM: f.gpsAccuracyM !== undefined ? parseFloat(f.gpsAccuracyM) : null,
                            capturedAt: f.gpsCapturedAt ? new Date(f.gpsCapturedAt) : undefined,
                        });

                        // Multi-commodity structure (replaces single cropType).
                        // Accepts `f.commodities` array, or falls back to
                        // wrapping legacy `f.cropType` into an equivalent
                        // single-commodity entry for mobile-app clients not
                        // yet updated to the new "Add Commodity" format.
                        let commodityInputs: CommodityInput[] = Array.isArray(f.commodities) ? f.commodities : [];
                        if (commodityInputs.length === 0 && f.cropType) {
                            commodityInputs = [{ commodityName: f.cropType, role: CommodityRole.PRIMARY, croppingSystem: CroppingSystem.MONOCROP }];
                        }
                        if (commodityInputs.length > 0) {
                            const { plots } = await buildPlotsForFarm(savedFarm, commodityInputs);
                            for (const plot of plots) {
                                plot.farm = savedFarm;
                                plot.farmId = savedFarm.id;
                            }
                            const savedPlots = await queryRunner.manager.save(Plot, plots);
                            savedFarm.cropType = deriveLegacyCropType(savedPlots);
                            await queryRunner.manager.save(Farm, savedFarm);
                        }
                    }
                } else if (farmName) {
                    // Fallback to flat fields if farms array not used
                    const farm = new Farm();
                    farm.name = farmName;
                    farm.ownershipType = ownership;
                    farm.farmRegistrationStatus = regStatus;
                    farm.totalAreaHa = areaHa ? parseFloat(areaHa) : 0;
                    farm.farmNotes = farmNotes;
                    farm.manualSizeInput = farmSizeManual;
                    farm.manualSizeUnit = farmUnitManual;
                    // EUDR due-diligence attributes (parity with admin panel's
                    // multi-farm array path above)
                    if (numberOfTrees) farm.numberOfTrees = parseInt(numberOfTrees);
                    if (yearsInCultivation) farm.yearsInCultivation = parseInt(yearsInCultivation);
                    farm.harvestSeason = harvestSeason;
                    farm.averageYield = averageYield;
                    farm.buyers = buyers;
                    farm.useChemicals = useChemicals === 'true' || useChemicals === true;
                    farm.extensionServices = extensionServices === 'true' || extensionServices === true;
                    farm.farmAddress = farmAddress;
                    // Farm's own GPS reference point (task spec: capture
                    // the farm's GPS coordinate explicitly, independent of
                    // the farmer's residential lat/lng below). Stored even
                    // when a boundary polygon is also present, so the farm
                    // always has a single reference point on record.
                    if (farmLat !== undefined && farmLat !== null && farmLat !== '') {
                        farm.farmLatitude = parseFloat(farmLat);
                    }
                    if (farmLng !== undefined && farmLng !== null && farmLng !== '') {
                        farm.farmLongitude = parseFloat(farmLng);
                    }

                    if (boundaryJson) {
                        try {
                            const boundary = JSON.parse(boundaryJson);
                            const geom = boundary.geometry || boundary;
                            farm.location = geom;
                            // Record provenance at capture time: surveyed polygon vs
                            // a client that replayed the old synthetic-square shape.
                            annotateGeometryProvenance(farm);
                        } catch (e) {
                            console.error("Invalid GeoJSON", e);
                        }
                    } else if (farmLat && farmLng) {
                        // Prefer the farm's own GPS point when it was
                        // explicitly captured - more correct than reusing
                        // the farmer's residential coordinate below.
                        //
                        // Stored as a Point (NOT a generated square): a single
                        // coordinate is a location, not a boundary.
                        farm.location = { type: 'Point', coordinates: [parseFloat(farmLng), parseFloat(farmLat)] };
                        farm.geometrySource = GeometrySource.RECORDED_POINT;
                        farm.boundaryReviewFlag = true;
                        farm.boundaryReviewReason =
                            "Registered with a single GPS point and no surveyed boundary. A boundary must be surveyed before assessment.";
                    } else if (lat && lng) {
                        // Legacy fallback (preserved for backward
                        // compatibility): if no farm GPS was captured
                        // either, fall back to the farmer's residential
                        // lat/lng as before.
                        const point = { type: 'Point', coordinates: [parseFloat(lng), parseFloat(lat)] };
                        farm.location = point;
                        farm.geometrySource = GeometrySource.RECORDED_POINT;
                        farm.boundaryReviewFlag = true;
                        farm.boundaryReviewReason =
                            "Registered with the farmer's residential coordinate only (no farm GPS, no surveyed boundary). Boundary must be surveyed before assessment.";
                    }

                    // Map farm photos to this single farm
                    const farmPhotos = files?.filter(file => file.fieldname === 'farmPhotos[]' || file.fieldname === 'farmPhotos');
                    if (farmPhotos && farmPhotos.length > 0) {
                        farm.farmPhotos = await uploadFilesToCloudinary(farmPhotos);
                    }

                    farm.farmer = farmer;

                    // GPS polygon / farm-area geometry validation — same
                    // gate as the farmsData[] array path above and every
                    // other farm-creation entry point.
                    const geometryResult = await validateAndAnnotateFarm(farm, {
                        gpsAccuracyM: gpsAccuracyM !== undefined ? parseFloat(gpsAccuracyM) : null,
                    });
                    assertGeometryNotBlocking(geometryResult);

                    const savedFarm = await queryRunner.manager.save(Farm, farm);
                    createdFarmIds.push(savedFarm.id);
                    createdFarms.push(savedFarm);

                    // Monitoring: "Last reported location" - GPS captured at
                    // farm record capture, for the mobile app's LIVE flat
                    // farmName fallback registration path. Same reasoning as
                    // the farmsData[] array loop above: registeredByUserId
                    // comes from the authenticated JWT, and the farm's own
                    // client-supplied gpsCapturedAt is used (never "now") so
                    // a delayed/retried request can't look more recent than
                    // it actually was.
                    await recordFarmCaptureFieldEvent({
                        farmId: savedFarm.id,
                        enumeratorId: registeredByUserId,
                        latitude: savedFarm.farmLatitude,
                        longitude: savedFarm.farmLongitude,
                        gpsAccuracyM: gpsAccuracyM !== undefined ? parseFloat(gpsAccuracyM) : null,
                        capturedAt: gpsCapturedAt ? new Date(gpsCapturedAt) : undefined,
                    });

                    if (crop) {
                        const commodityInputs: CommodityInput[] = [{ commodityName: crop, role: CommodityRole.PRIMARY, croppingSystem: CroppingSystem.MONOCROP }];
                        const { plots } = await buildPlotsForFarm(savedFarm, commodityInputs);
                        for (const plot of plots) {
                            plot.farm = savedFarm;
                            plot.farmId = savedFarm.id;
                        }
                        const savedPlots = await queryRunner.manager.save(Plot, plots);
                        savedFarm.cropType = deriveLegacyCropType(savedPlots);
                        await queryRunner.manager.save(Farm, savedFarm);
                    }
                }

                // EUDR compliance documents (National ID, Land Deed, Lease
                // Agreement, Customary/Community Authorization, Cooperative
                // Membership Document, etc.) - uploaded via the mobile app's
                // Compliance Documents step. Files are sent under the field
                // name "complianceDocuments" (one entry per document), with
                // a parallel JSON array "complianceDocTypes" (same order)
                // naming each file's DocumentType. Attached to the first/
                // primary farm created above, matching how farmPhotos and
                // boundary evidence are scoped to createdFarmIds[0].
                const complianceDocFiles = files?.filter(
                    (f) => f.fieldname === 'complianceDocuments'
                );
                if (
                    complianceDocFiles &&
                    complianceDocFiles.length > 0 &&
                    createdFarmIds[0]
                ) {
                    let docTypes: string[] = [];
                    try {
                        docTypes = body.complianceDocTypes
                            ? JSON.parse(body.complianceDocTypes)
                            : [];
                    } catch (e) {
                        console.error('Invalid complianceDocTypes JSON', e);
                    }
                    const primaryFarm = await queryRunner.manager.findOne(Farm, {
                        where: { id: createdFarmIds[0] },
                    });
                    if (primaryFarm) {
                        for (let i = 0; i < complianceDocFiles.length; i++) {
                            const documentUrl = await uploadFileToCloudinary(
                                complianceDocFiles[i]
                            );
                            const type =
                                (docTypes[i] as DocumentType) ||
                                DocumentType.OTHER;
                            const doc = queryRunner.manager.create(FarmDocument, {
                                farm: primaryFarm,
                                farmId: primaryFarm.id,
                                type,
                                documentUrl,
                                status: DocumentStatus.PENDING,
                            });
                            await queryRunner.manager.save(FarmDocument, doc);
                        }
                    }
                }

                // ── Mint a GeoID + farm QR for every farm registered in this request ──
                // Best-effort: GeoID failure does NOT abort farmer registration. Each
                // farm gets its own GeoID (derived from its geometry) and its own
                // farm-scan QR code (for WHIMO / trader scanning). Mirrors the
                // equivalent block in FarmerController.create() - this mobile-app
                // registration path (POST /auth/register-farmer) previously had NO
                // GeoID-minting logic at all, meaning farms registered via the
                // Flutter inspector app never got a GeoID.
                if (createdFarms.length > 0) {
                    const geoIdSvc = getGeoIdService();
                    for (const savedFarm of createdFarms) {
                        try {
                            const geometry = GeoIdService.normaliseGeometry(savedFarm.location);
                            if (geometry) {
                                const result = await geoIdSvc.mintGeoId(geometry, savedFarm.id);
                                savedFarm.geoId = result.geoid;
                                savedFarm.geoIdUri = result.uri;
                                const feature = GeoIdService.buildFarmGeoJsonFeature(savedFarm);
                                if (feature) {
                                    savedFarm.farmQrCode = await GeoIdService.encodeGeoJsonQr(
                                        feature,
                                        () => GeoIdService.buildFarmGeoJsonFeatureCentroidOnly(savedFarm) ?? feature,
                                    );
                                }
                                await queryRunner.manager.save(Farm, savedFarm);
                                console.log(`[GeoID] Minted ${result.geoid} for farm ${savedFarm.id} (mobile farmer reg)`);
                            }
                        } catch (geoErr: any) {
                            console.warn(`[GeoID] Mint failed for farm ${savedFarm.id} (non-fatal): ${geoErr.message}`);
                        }
                    }
                }

                // Generate the farmer's ID-card QR now that every farm above has had
                // a chance to mint its GeoID — encodes a GeoJSON FeatureCollection
                // (one Feature per farm) so WHIMO's scanner (raw-text GeoJSON parse,
                // no HTTP fetch - see GeoIdService.farmScanUrl's comment) finds real
                // geometry the moment the card is scanned, with farmerId/profileUrl
                // along for LACRA's own tooling. Best-effort, same as GeoID minting
                // above: a QR-render hiccup must not abort registration.
                try {
                    const publicProfileUrl = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/public/farmers/${farmer.id}`;
                    const featureCollection = GeoIdService.buildFarmerGeoJsonFeatureCollection(
                        { id: farmer.id, farmerId: farmer.farmerId, farms: createdFarms },
                        publicProfileUrl,
                    );
                    farmer.qrCode = await GeoIdService.encodeGeoJsonQr(
                        featureCollection,
                        () => GeoIdService.buildFarmerGeoJsonFeatureCollectionCentroidOnly(
                            { id: farmer.id, farmerId: farmer.farmerId, farms: createdFarms },
                            publicProfileUrl,
                        ),
                    );
                    await queryRunner.manager.save(Farmer, farmer);
                } catch (qrErr: any) {
                    console.warn(`[GeoID] Farmer QR generation failed for ${farmer.id} (non-fatal): ${qrErr.message}`);
                }

                await queryRunner.commitTransaction();

                // ── Queue automatic satellite assessment (live mobile registration) ──
                // Deliberately AFTER commitTransaction(), not inside the transaction.
                // AssessmentQueueService writes through its OWN repositories
                // (AppDataSource.getRepository), which use separate connections and
                // therefore cannot see rows that are not yet committed. Enqueueing
                // before the commit would find no plots and silently queue nothing —
                // the exact blind spot this change exists to close.
                //
                // Runs on EVERY farm this submission created (not just the first):
                // a multi-farm payload produces one job per eligible plot, so each
                // verdict attaches to the right parcel.
                //
                // Best-effort by design: the field data is already committed and is
                // the irreplaceable part of the submission, so a queueing failure
                // must never turn a successful registration into an error response.
                // enqueueAssessmentSafely() swallows and logs per-farm; the extra
                // try/catch here guards the unlikely case of it throwing outright.
                const assessmentSummaries: Record<string, any> = {};
                for (const farmId of createdFarmIds) {
                    try {
                        assessmentSummaries[farmId] = await enqueueAssessmentSafely(
                            farmId,
                            "farmer registered (mobile live)",
                        );
                    } catch (queueErr: any) {
                        // Logged with the farm id so the record can be found and
                        // requeued (scripts/backfill-plot-assessments.ts), since the
                        // response the client sees cannot carry a retry instruction.
                        console.error(
                            `[assessment-queue] Live registration queued no assessment for farm ${farmId} ` +
                            `(farmer ${farmer.id}, clientRecordId ${clientRecordId ?? "none"}): ` +
                            `${queueErr?.message}`
                        );
                        assessmentSummaries[farmId] = {
                            queued: 0,
                            reused: 0,
                            boundaryReview: 0,
                            error: "Assessment could not be queued automatically.",
                        };
                    }
                }

                // Return the created farmer/farm ids so the mobile app can, when using
                // the new EUDR 4+ point boundary capture mode, follow up with
                // PUT /farms/:id/boundary-evidence to attach the per-point geotagged
                // photos (farmId here refers to the first/primary farm created).
                return successResponse(
                    res,
                    {
                        farmerId: farmer.id,
                        farmId: createdFarmIds[0] || null,
                        farmIds: createdFarmIds,
                        // Same key the offline-sync response uses, so the client can
                        // see screening was queued without waiting for WhISP.
                        assessmentQueued: assessmentSummaries,
                    },
                    "Registration successful. Pending approval.",
                    201
                );
            } catch (error: any) {
                await queryRunner.rollbackTransaction();
                console.error("Farmer Register Error", error);

                // Handle unique constraint violation (Postgres code 23505)
                if (error.code === '23505') {
                    // Try to extract field from detail "Key (email)=(...) already exists."
                    const detail = error.detail;
                    if (detail) {
                        const match = detail.match(/Key \((.*?)\)=\(.*?\) already exists/);
                        if (match && match[1]) {
                            return errorResponse(res, `Duplicate entry: ${match[1]} already exists.`, [], 400);
                        }
                    }
                    // Fallback if detail parsing fails but we know it's a unique constraint
                    return errorResponse(res, "Duplicate entry found. Please check email or ID fields.", [], 400);
                }

                if (error.isGeometryValidationError) {
                    return errorResponse(res, error.message, [error.message], 400);
                }

                return errorResponse(res, "Error registering farmer", [error.message], 500);
            } finally {
                await queryRunner.release();
            }
        } catch (error: any) {
            console.error("Auth Controller Error", error);
            return errorResponse(res, "Internal server error", [error.message], 500);
        }
    }

    async getPendingUsers(req: Request, res: Response) {
        try {
            const users = await this.userRepository.find({
                where: { status: UserStatus.PENDING },
                order: { createdAt: 'DESC' }
            });
            return successResponse(res, users);
        } catch (error: any) {
            return errorResponse(res, "Error fetching pending users", [error.message], 500);
        }
    }

    async approveUser(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const user = await this.userRepository.findOneBy({ id });
            if (!user) return errorResponse(res, "User not found", [], 404);

            const previousStatus = user.status;
            user.status = UserStatus.ACTIVE;
            await this.userRepository.save(user);

            const requester = (req as any).user;
            await this.userAuditLogRepository.save(
                this.userAuditLogRepository.create({
                    userId: user.id,
                    action: UserAuditAction.APPROVED,
                    previousValue: previousStatus,
                    newValue: UserStatus.ACTIVE,
                    performedByUserId: requester?.id || null,
                    performedByName: requester?.name || null,
                    notes: null,
                })
            );

            return successResponse(res, null, "User approved successfully");
        } catch (error: any) {
            return errorResponse(res, "Error approving user", [error.message], 500);
        }
    }

    async rejectUser(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const user = await this.userRepository.findOneBy({ id });
            if (!user) return errorResponse(res, "User not found", [], 404);

            const previousStatus = user.status;
            user.status = UserStatus.REJECTED;
            await this.userRepository.save(user);

            const requester = (req as any).user;
            await this.userAuditLogRepository.save(
                this.userAuditLogRepository.create({
                    userId: user.id,
                    action: UserAuditAction.REJECTED,
                    previousValue: previousStatus,
                    newValue: UserStatus.REJECTED,
                    performedByUserId: requester?.id || null,
                    performedByName: requester?.name || null,
                    notes: null,
                })
            );

            return successResponse(res, null, "User rejected");
        } catch (error: any) {
            return errorResponse(res, "Error rejecting user", [error.message], 500);
        }
    }
}
