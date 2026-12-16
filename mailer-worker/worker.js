/**
 * Weisdom Design Build — Cloudflare Worker Mailer Proxy
 * Protected by:
 *   1. Cloudflare Turnstile CAPTCHA (Server-side Siteverify)
 *   2. Per-IP Rate Limiter via Durable Objects SQLite (Max 2 attempts, then 30-minute block)
 *   3. Server-generated Cryptographic 6-digit OTP + HMAC-SHA256 verification
 *   4. Strict Origin/CORS allowlist & Resend Secret Isolation
 */

import { DurableObject } from "cloudflare:workers";

const MAX_ATTEMPTS = 2;
const WINDOW_MS = 30 * 60 * 1000; // 30 minutes
const BLOCK_MS = 30 * 60 * 1000;  // 30 minutes block after 2 attempts
const OTP_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes OTP lifetime

const ALLOWED_ORIGINS = [
    "https://weisdom.co.in",
    "https://www.weisdom.co.in",
    "https://7dayscreation.github.io"
];

function isAllowedOrigin(origin) {
    if (!origin) return true;
    if (ALLOWED_ORIGINS.includes(origin)) return true;
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

function buildCorsHeaders(origin) {
    return {
        "Access-Control-Allow-Origin": origin && isAllowedOrigin(origin) ? origin : "https://weisdom.co.in",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Pin",
        "Vary": "Origin"
    };
}

function jsonResponse(payload, status, origin, extraHeaders = {}) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            "Content-Type": "application/json",
            ...buildCorsHeaders(origin),
            ...extraHeaders
        }
    });
}

// ── Durable Object: Per-IP SQLite Rate Limiter ──────────────────────────────
export class IpRateLimiter extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        ctx.blockConcurrencyWhile(async () => {
            this.ctx.storage.sql.exec(`
                CREATE TABLE IF NOT EXISTS rate_state (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    attempts INTEGER NOT NULL DEFAULT 0,
                    window_start INTEGER NOT NULL DEFAULT 0,
                    blocked_until INTEGER NOT NULL DEFAULT 0
                )
            `);
        });
    }

    _getState(now) {
        const rows = this.ctx.storage.sql
            .exec("SELECT attempts, window_start, blocked_until FROM rate_state WHERE id = 1")
            .toArray();

        if (rows.length === 0) {
            return { attempts: 0, window_start: now, blocked_until: 0 };
        }
        return rows[0];
    }

    _saveState(attempts, windowStart, blockedUntil) {
        this.ctx.storage.sql.exec(
            `INSERT INTO rate_state (id, attempts, window_start, blocked_until)
             VALUES (1, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               attempts = excluded.attempts,
               window_start = excluded.window_start,
               blocked_until = excluded.blocked_until`,
            attempts,
            windowStart,
            blockedUntil
        );
    }

    async isBlocked() {
        const now = Date.now();
        const state = this._getState(now);
        if (state.blocked_until > now) {
            return {
                blocked: true,
                retryAfterSeconds: Math.max(1, Math.ceil((state.blocked_until - now) / 1000)),
                attempts: state.attempts
            };
        }
        return { blocked: false, retryAfterSeconds: 0, attempts: state.attempts };
    }

    async consumeAttempt() {
        const now = Date.now();
        let { attempts, window_start, blocked_until } = this._getState(now);

        // Currently blocked
        if (blocked_until > now) {
            return {
                allowed: false,
                blocked: true,
                attempts,
                remainingAttempts: 0,
                retryAfterSeconds: Math.max(1, Math.ceil((blocked_until - now) / 1000))
            };
        }

        // Previous block or 30-min window expired -> reset cleanly
        if ((blocked_until > 0 && blocked_until <= now) || now - window_start >= WINDOW_MS) {
            attempts = 0;
            window_start = now;
            blocked_until = 0;
        }

        // After 2 attempts, the 3rd attempt triggers a 30-minute block
        if (attempts >= MAX_ATTEMPTS) {
            const newBlockedUntil = now + BLOCK_MS;
            this._saveState(attempts, window_start, newBlockedUntil);
            return {
                allowed: false,
                blocked: true,
                attempts,
                remainingAttempts: 0,
                retryAfterSeconds: Math.ceil(BLOCK_MS / 1000)
            };
        }

        const nextAttempts = attempts + 1;
        this._saveState(nextAttempts, window_start, 0);

        return {
            allowed: true,
            blocked: false,
            attempts: nextAttempts,
            remainingAttempts: Math.max(0, MAX_ATTEMPTS - nextAttempts),
            retryAfterSeconds: 0
        };
    }
}

// ── Durable Object: Central SQLite Lead Store (Exhibition + Website Leads) ─
export class LeadStore extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        ctx.blockConcurrencyWhile(async () => {
            this.ctx.storage.sql.exec(`
                CREATE TABLE IF NOT EXISTS leads (
                    id TEXT PRIMARY KEY,
                    type TEXT NOT NULL,
                    name TEXT NOT NULL,
                    phone TEXT NOT NULL,
                    email TEXT DEFAULT '',
                    project TEXT NOT NULL DEFAULT 'Ample Living',
                    unit_interest TEXT DEFAULT '',
                    visit_date TEXT DEFAULT '',
                    visit_time TEXT DEFAULT '',
                    notes TEXT DEFAULT '',
                    dpdp_consent INTEGER NOT NULL DEFAULT 1,
                    dpdp_timestamp TEXT NOT NULL,
                    otp_verified INTEGER NOT NULL DEFAULT 0,
                    source TEXT DEFAULT '',
                    created_at TEXT NOT NULL
                )
            `);
        });
    }

    async addLead(lead) {
        const now = new Date().toISOString();
        const id = lead.id || `lead_${crypto.randomUUID().slice(0, 12)}`;
        const createdAt = lead.created_at || now;
        const dpdpTs = lead.dpdp_timestamp || now;

        this.ctx.storage.sql.exec(
            `INSERT INTO leads (
                id, type, name, phone, email, project, unit_interest,
                visit_date, visit_time, notes, dpdp_consent, dpdp_timestamp,
                otp_verified, source, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                phone = excluded.phone,
                email = excluded.email,
                project = excluded.project,
                unit_interest = excluded.unit_interest,
                visit_date = excluded.visit_date,
                visit_time = excluded.visit_time,
                notes = excluded.notes,
                otp_verified = excluded.otp_verified`,
            String(id).slice(0, 64),
            String(lead.type || "expo_lead").slice(0, 32),
            String(lead.name || "").trim().slice(0, 120),
            String(lead.phone || "").trim().slice(0, 24),
            String(lead.email || "").trim().slice(0, 160),
            String(lead.project || "Ample Living").trim().slice(0, 80),
            String(lead.unit_interest || "").trim().slice(0, 80),
            String(lead.visit_date || "").trim().slice(0, 32),
            String(lead.visit_time || "").trim().slice(0, 48),
            String(lead.notes || "").trim().slice(0, 600),
            lead.dpdp_consent ? 1 : 0,
            String(dpdpTs).slice(0, 48),
            lead.otp_verified ? 1 : 0,
            String(lead.source || "").trim().slice(0, 120),
            String(createdAt).slice(0, 48)
        );

        return {
            id,
            type: lead.type || "expo_lead",
            name: String(lead.name || "").trim().slice(0, 120),
            phone: String(lead.phone || "").trim().slice(0, 24),
            email: String(lead.email || "").trim().slice(0, 160),
            project: String(lead.project || "Ample Living").trim().slice(0, 80),
            unit_interest: String(lead.unit_interest || "").trim().slice(0, 80),
            visit_date: String(lead.visit_date || "").trim().slice(0, 32),
            visit_time: String(lead.visit_time || "").trim().slice(0, 48),
            notes: String(lead.notes || "").trim().slice(0, 600),
            dpdp_consent: Boolean(lead.dpdp_consent),
            dpdp_timestamp: dpdpTs,
            otp_verified: Boolean(lead.otp_verified),
            source: String(lead.source || "").trim().slice(0, 120),
            created_at: createdAt
        };
    }

    async listLeads(limit = 1000) {
        const safeLimit = Math.min(Math.max(1, Number(limit) || 1000), 2000);
        const rows = this.ctx.storage.sql
            .exec("SELECT * FROM leads ORDER BY created_at DESC LIMIT ?", safeLimit)
            .toArray();
        return rows.map((r) => ({
            ...r,
            dpdp_consent: Boolean(r.dpdp_consent),
            otp_verified: Boolean(r.otp_verified)
        }));
    }

    async deleteLead(id) {
        this.ctx.storage.sql.exec("DELETE FROM leads WHERE id = ?", String(id || ""));
        return { deleted: true };
    }

    async clearLeads(typeFilter) {
        if (typeFilter && typeFilter !== "all") {
            this.ctx.storage.sql.exec("DELETE FROM leads WHERE type = ?", String(typeFilter));
        } else {
            this.ctx.storage.sql.exec("DELETE FROM leads");
        }
        return { cleared: true };
    }
}

async function timingSafeEquals(input, secret) {
    if (typeof input !== "string" || typeof secret !== "string" || !secret) return false;
    const enc = new TextEncoder();
    const [hA, hB] = await Promise.all([
        crypto.subtle.digest("SHA-256", enc.encode(input)),
        crypto.subtle.digest("SHA-256", enc.encode(secret))
    ]);
    const a = new Uint8Array(hA);
    const b = new Uint8Array(hB);
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
        diff |= a[i] ^ b[i];
    }
    return diff === 0;
}

// ── Cryptographic OTP & HMAC Helpers ────────────────────────────────────────
function generateSecureOtp() {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return String(100000 + (buf[0] % 900000));
}

function toBase64Url(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) {
        bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str) {
    const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
}

async function getOtpHmacKey(env) {
    const secretMaterial = `${env.TURNSTILE_SECRET || ""}:${env.RESEND_API_KEY || ""}`;
    return crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secretMaterial),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"]
    );
}

async function createOtpToken(env, email, otp) {
    const exp = Date.now() + OTP_EXPIRY_MS;
    const payload = `${String(email).trim().toLowerCase()}|${String(otp).trim()}|${exp}`;
    const key = await getOtpHmacKey(env);
    const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
    return `${exp}.${toBase64Url(new Uint8Array(sig))}`;
}

async function verifyOtpToken(env, email, otpEntered, otpToken) {
    if (!otpToken || typeof otpToken !== "string" || !otpToken.includes(".")) {
        return { valid: false, reason: "INVALID_OTP" };
    }
    const [expStr, sigStr] = otpToken.split(".", 2);
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || Date.now() > exp) {
        return { valid: false, reason: "OTP_EXPIRED" };
    }
    try {
        const payload = `${String(email).trim().toLowerCase()}|${String(otpEntered).trim()}|${exp}`;
        const key = await getOtpHmacKey(env);
        const sigBytes = fromBase64Url(sigStr);
        const ok = await crypto.subtle.verify("HMAC", key, sigBytes, new TextEncoder().encode(payload));
        return ok ? { valid: true } : { valid: false, reason: "INVALID_OTP" };
    } catch {
        return { valid: false, reason: "INVALID_OTP" };
    }
}

// ── Turnstile Siteverify ────────────────────────────────────────────────────
async function verifyTurnstile(env, token, expectedAction, clientIp) {
    const turnstileSecret = (env.TURNSTILE_SECRET || "").trim();
    if (!turnstileSecret) {
        return { ok: false, error: "TURNSTILE_SECRET is not configured on Worker" };
    }

    const expectedHostnames = new Set(
        (env.TURNSTILE_HOSTNAMES || "")
            .split(",")
            .map((h) => h.trim().toLowerCase())
            .filter(Boolean)
    );

    if (typeof token !== "string" || token.length === 0 || token.length > 2048 || expectedHostnames.size === 0) {
        return { ok: false, error: "Please complete the Cloudflare security verification." };
    }

    let result;
    try {
        const resp = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            signal: AbortSignal.timeout(10_000),
            body: new URLSearchParams({
                secret: turnstileSecret,
                response: token,
                remoteip: clientIp
            })
        });
        if (!resp.ok) {
            return { ok: false, error: `Turnstile verification failed (${resp.status})` };
        }
        result = await resp.json();
    } catch {
        return { ok: false, error: "Could not verify Cloudflare CAPTCHA. Please retry." };
    }

    const hostname = (result.hostname || "").toLowerCase();
    if (!result.success || result.action !== expectedAction || !expectedHostnames.has(hostname)) {
        console.error(
            JSON.stringify({
                event: "turnstile_rejected",
                success: Boolean(result.success),
                action: result.action || null,
                expectedAction,
                hostname
            })
        );
        return { ok: false, error: "Security verification failed. Please refresh and try again." };
    }

    return { ok: true };
}

// ── Resend Dispatch Helper ──────────────────────────────────────────────────
function resolveSender(requestedFrom) {
    const clean = (requestedFrom || "").trim();
    if (clean && !clean.includes("onboarding@resend.dev")) {
        return clean;
    }
    return "Weisdom Design Build <noreply@weisdom.co.in>";
}

async function sendViaResend(apiKey, { from, to, subject, html }) {
    const resendResponse = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${apiKey}`
        },
        body: JSON.stringify({
            from: resolveSender(from),
            to: Array.isArray(to) ? to : [to],
            subject,
            html
        })
    });
    const data = await resendResponse.json().catch(() => ({}));
    return { ok: resendResponse.ok, status: resendResponse.status, data };
}

function buildRateLimitResponse(retryAfterSeconds, origin) {
    const mins = Math.max(1, Math.ceil(retryAfterSeconds / 60));
    return jsonResponse(
        {
            error: `Maximum 2 attempts reached. Your IP is temporarily blocked for ${mins} minute${mins > 1 ? "s" : ""}. Please try again later.`,
            code: "IP_RATE_LIMITED",
            retryAfterSeconds,
            retryAfterMinutes: mins
        },
        429,
        origin,
        { "Retry-After": String(retryAfterSeconds) }
    );
}

// ── Main Fetch Handler ──────────────────────────────────────────────────────
export default {
    async fetch(request, env, ctx) {
        const origin = request.headers.get("Origin");

        if (!isAllowedOrigin(origin)) {
            console.error(JSON.stringify({ event: "cors_rejected", origin }));
            return jsonResponse({ error: "Origin not allowed" }, 403, origin);
        }

        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: buildCorsHeaders(origin) });
        }

        if (request.method === "GET") {
            return jsonResponse(
                {
                    ok: true,
                    service: "weisdom-mailer",
                    secretConfigured: Boolean(env.RESEND_API_KEY && env.RESEND_API_KEY.trim()),
                    turnstileConfigured: Boolean(env.TURNSTILE_SECRET && env.TURNSTILE_SECRET.trim()),
                    rateLimiterReady: Boolean(env.IP_RATE_LIMITER),
                    leadStoreReady: Boolean(env.LEAD_STORE),
                    adminPinConfigured: Boolean(env.ADMIN_PIN && env.ADMIN_PIN.trim()),
                    rateLimitPolicy: { maxAttempts: MAX_ATTEMPTS, blockMinutes: 30 }
                },
                200,
                origin
            );
        }

        if (request.method !== "POST") {
            return jsonResponse({ error: "Method not allowed" }, 405, origin);
        }

        try {
            const data = await request.json();

            // ── 0. Property Exhibition Lead Submission (No Email, No Booth IP Block) ──
            if (data.kind === "expo_lead") {
                if (!env.LEAD_STORE) {
                    return jsonResponse({ error: "Lead storage is not configured" }, 500, origin);
                }
                // Silent drop for honeypot bots
                if (data.website && String(data.website).trim() !== "") {
                    return jsonResponse({ ok: true, id: "ignored" }, 200, origin);
                }
                const cleanName = String(data.name || "").trim();
                const cleanPhone = String(data.phone || "").trim();
                const phoneDigits = cleanPhone.replace(/[^0-9]/g, "");
                const cleanEmail = String(data.email || "").trim();

                if (cleanName.length < 2) {
                    return jsonResponse({ error: "Please enter a valid full name." }, 400, origin);
                }
                if (phoneDigits.length < 10 || phoneDigits.length > 13) {
                    return jsonResponse({ error: "Please enter a valid 10-digit mobile number." }, 400, origin);
                }
                if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
                    return jsonResponse({ error: "Please enter a valid email address." }, 400, origin);
                }
                if (!data.dpdp_consent) {
                    return jsonResponse({ error: "Consent under DPDP Act 2023 is required." }, 400, origin);
                }

                const leadStore = env.LEAD_STORE.getByName("global-leads");
                const saved = await leadStore.addLead({
                    id: data.id,
                    type: "expo_lead",
                    name: cleanName,
                    phone: cleanPhone,
                    email: cleanEmail,
                    project: data.project || "Ample Living",
                    unit_interest: data.unit_interest || "",
                    notes: data.notes || "",
                    dpdp_consent: true,
                    dpdp_timestamp: data.dpdp_timestamp || new Date().toISOString(),
                    otp_verified: false,
                    source: data.source || "/expo/"
                });

                console.log(JSON.stringify({ event: "expo_lead_saved", id: saved.id }));
                return jsonResponse({ ok: true, lead: saved }, 200, origin);
            }

            // ── 0B. Admin Console Lead Queries (PIN Authenticated) ─────────────
            if (data.kind === "admin_list_leads" || data.kind === "admin_delete_lead" || data.kind === "admin_clear_leads") {
                if (!env.LEAD_STORE) {
                    return jsonResponse({ error: "Lead storage is not configured" }, 500, origin);
                }
                const providedPin = (request.headers.get("X-Admin-Pin") || data.adminPin || "").trim();
                const expectedPin = (env.ADMIN_PIN || "").trim();
                const authorized = await timingSafeEquals(providedPin, expectedPin);
                if (!authorized) {
                    return jsonResponse({ error: "Unauthorized admin PIN", code: "UNAUTHORIZED" }, 401, origin);
                }

                const leadStore = env.LEAD_STORE.getByName("global-leads");
                if (data.kind === "admin_list_leads") {
                    const leads = await leadStore.listLeads(data.limit);
                    return jsonResponse({ ok: true, leads }, 200, origin);
                }
                if (data.kind === "admin_delete_lead") {
                    if (!data.id) return jsonResponse({ error: "Missing lead id" }, 400, origin);
                    await leadStore.deleteLead(data.id);
                    return jsonResponse({ ok: true }, 200, origin);
                }
                if (data.kind === "admin_clear_leads") {
                    await leadStore.clearLeads(data.typeFilter || "all");
                    return jsonResponse({ ok: true }, 200, origin);
                }
            }

            const apiKey = (env.RESEND_API_KEY && env.RESEND_API_KEY.trim()) || data.apiKey;
            if (!apiKey) {
                return jsonResponse(
                    { error: "Missing RESEND_API_KEY secret in Cloudflare Worker" },
                    400,
                    origin
                );
            }

            const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
            const limiter = env.IP_RATE_LIMITER.getByName("ip:" + clientIp);

            // Step A: Step 2 Site Visit Confirmation (Verifies server-signed OTP Proof — no extra Turnstile solve required)
            if (data.kind === "visit_confirm") {
                if (!data.visitorEmail || !data.otpEntered || !data.otpToken || !data.visitorHtml) {
                    return jsonResponse({ error: "Missing confirmation parameters" }, 400, origin);
                }

                const otpCheck = await verifyOtpToken(env, data.visitorEmail, data.otpEntered, data.otpToken);
                if (!otpCheck.valid) {
                    return jsonResponse(
                        {
                            error:
                                otpCheck.reason === "OTP_EXPIRED"
                                    ? "Verification code expired. Please request a new OTP."
                                    : "Invalid 6-digit OTP code. Please check your email and try again.",
                            code: otpCheck.reason
                        },
                        400,
                        origin
                    );
                }

                const sends = [
                    sendViaResend(apiKey, {
                        from: data.from,
                        to: data.visitorEmail,
                        subject: data.visitorSubject,
                        html: data.visitorHtml
                    })
                ];
                if (data.adminEmail && data.adminHtml) {
                    sends.push(
                        sendViaResend(apiKey, {
                            from: data.from,
                            to: data.adminEmail,
                            subject: data.adminSubject,
                            html: data.adminHtml
                        })
                    );
                }
                const results = await Promise.all(sends);
                const primary = results[0];
                if (primary.ok && env.LEAD_STORE && data.lead) {
                    const leadStore = env.LEAD_STORE.getByName("global-leads");
                    ctx.waitUntil(leadStore.addLead({ ...data.lead, type: "site_visit", otp_verified: true }));
                }
                console.log(JSON.stringify({ event: "visit_confirm_dispatch", ok: primary.ok, status: primary.status }));
                return jsonResponse(primary.data, primary.status, origin);
            }

            // Step B: All Turnstile-gated email actions (otp, otp_resend, brochure, admin_test)
            const blockedStatus = await limiter.isBlocked();
            if (blockedStatus.blocked) {
                console.log(JSON.stringify({ event: "rate_limit_blocked_pre", ipHash: clientIp.slice(0, 8), retryAfterSeconds: blockedStatus.retryAfterSeconds }));
                return buildRateLimitResponse(blockedStatus.retryAfterSeconds, origin);
            }

            const actionMap = {
                otp: "schedule_visit",
                otp_resend: "resend_otp",
                brochure: "brochure",
                admin_test: "admin_test"
            };
            const expectedAction = actionMap[data.kind];
            if (!expectedAction) {
                return jsonResponse({ error: "Unsupported request type" }, 400, origin);
            }

            const turnstileCheck = await verifyTurnstile(env, data.turnstileToken, expectedAction, clientIp);
            if (!turnstileCheck.ok) {
                return jsonResponse(
                    { error: turnstileCheck.error, code: "TURNSTILE_FAILED" },
                    403,
                    origin
                );
            }

            // Consume 1 rate-limit attempt ONLY after Turnstile passes
            const rateResult = await limiter.consumeAttempt();
            if (!rateResult.allowed) {
                console.log(JSON.stringify({ event: "rate_limit_triggered", retryAfterSeconds: rateResult.retryAfterSeconds }));
                return buildRateLimitResponse(rateResult.retryAfterSeconds, origin);
            }

            // 1. OTP Dispatch (Server-generated 6-digit OTP + HMAC verification token)
            if (data.kind === "otp" || data.kind === "otp_resend") {
                if (!data.to || !data.htmlTemplate) {
                    return jsonResponse({ error: "Missing OTP email parameters" }, 400, origin);
                }
                const otp = generateSecureOtp();
                const subject = `Your Weisdom Site Visit Verification Code: ${otp}`;
                const html = String(data.htmlTemplate).replaceAll("{{OTP}}", otp);

                const res = await sendViaResend(apiKey, {
                    from: data.from,
                    to: data.to,
                    subject,
                    html
                });
                console.log(
                    JSON.stringify({
                        event: "otp_dispatch",
                        ok: res.ok,
                        status: res.status,
                        remainingAttempts: rateResult.remainingAttempts
                    })
                );

                if (!res.ok) {
                    return jsonResponse(res.data, res.status, origin);
                }

                const otpToken = await createOtpToken(env, data.to, otp);
                return jsonResponse(
                    {
                        id: res.data.id,
                        otpToken,
                        remainingAttempts: rateResult.remainingAttempts
                    },
                    200,
                    origin
                );
            }

            // 2. Brochure Dispatch (Visitor + Admin in 1 counted attempt)
            if (data.kind === "brochure") {
                if (!data.visitorEmail || !data.visitorHtml || !data.visitorSubject) {
                    return jsonResponse({ error: "Missing brochure email parameters" }, 400, origin);
                }
                const sends = [
                    sendViaResend(apiKey, {
                        from: data.from,
                        to: data.visitorEmail,
                        subject: data.visitorSubject,
                        html: data.visitorHtml
                    })
                ];
                if (data.adminEmail && data.adminHtml) {
                    sends.push(
                        sendViaResend(apiKey, {
                            from: data.from,
                            to: data.adminEmail,
                            subject: data.adminSubject,
                            html: data.adminHtml
                        })
                    );
                }
                const results = await Promise.all(sends);
                const primary = results[0];
                if (primary.ok && env.LEAD_STORE && data.lead) {
                    const leadStore = env.LEAD_STORE.getByName("global-leads");
                    ctx.waitUntil(leadStore.addLead({ ...data.lead, type: "brochure_download" }));
                }
                console.log(
                    JSON.stringify({
                        event: "brochure_dispatch",
                        ok: primary.ok,
                        status: primary.status,
                        remainingAttempts: rateResult.remainingAttempts
                    })
                );
                return jsonResponse(
                    { ...primary.data, remainingAttempts: rateResult.remainingAttempts },
                    primary.status,
                    origin
                );
            }

            // 3. Admin Test Email
            if (data.kind === "admin_test") {
                if (!data.to || !data.subject || !data.html) {
                    return jsonResponse({ error: "Missing test email parameters" }, 400, origin);
                }
                const res = await sendViaResend(apiKey, {
                    from: data.from,
                    to: data.to,
                    subject: data.subject,
                    html: data.html
                });
                return jsonResponse(
                    { ...res.data, remainingAttempts: rateResult.remainingAttempts },
                    res.status,
                    origin
                );
            }

            return jsonResponse({ error: "Unsupported request" }, 400, origin);
        } catch (err) {
            console.error(JSON.stringify({ event: "worker_error", message: err.message }));
            return jsonResponse({ error: err.message }, 500, origin);
        }
    }
};
