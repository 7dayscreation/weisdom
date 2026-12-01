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
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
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
    async fetch(request, env) {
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
