/**
 * Weisdom Design Build — Cloudflare Worker Mailer Proxy
 * Deployable on Cloudflare Workers (Zero Cost / Free Tier)
 * Relays email dispatch requests to the Resend API (https://api.resend.com/emails)
 */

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

function jsonResponse(payload, status, origin) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            "Content-Type": "application/json",
            ...buildCorsHeaders(origin)
        }
    });
}

export default {
    async fetch(request, env) {
        const origin = request.headers.get("Origin");

        if (!isAllowedOrigin(origin)) {
            console.error(JSON.stringify({ event: "cors_rejected", origin }));
            return jsonResponse({ error: "Origin not allowed" }, 403, origin);
        }

        // Handle CORS Preflight
        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: buildCorsHeaders(origin) });
        }

        // Health-check endpoint (does NOT reveal secret value)
        if (request.method === "GET") {
            return jsonResponse(
                {
                    ok: true,
                    service: "weisdom-mailer",
                    secretConfigured: Boolean(env.RESEND_API_KEY && env.RESEND_API_KEY.trim())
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

            if (!data.to || !data.subject || !data.html) {
                return jsonResponse(
                    { error: "Missing required email fields: to, subject, html" },
                    400,
                    origin
                );
            }

            const to = Array.isArray(data.to) ? data.to : [data.to];
            const requestedFrom = (data.from || "").trim();
            const from =
                requestedFrom && !requestedFrom.includes("onboarding@resend.dev")
                    ? requestedFrom
                    : "Weisdom Design Build <noreply@weisdom.co.in>";

            const resendResponse = await fetch("https://api.resend.com/emails", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${apiKey}`
                },
                body: JSON.stringify({
                    from,
                    to,
                    subject: data.subject,
                    html: data.html
                })
            });

            const result = await resendResponse.json();
            console.log(
                JSON.stringify({
                    event: "resend_dispatch",
                    status: resendResponse.status,
                    ok: resendResponse.ok,
                    recipientCount: to.length
                })
            );

            return jsonResponse(result, resendResponse.status, origin);
        } catch (err) {
            console.error(JSON.stringify({ event: "worker_error", message: err.message }));
            return jsonResponse({ error: err.message }, 500, origin);
        }
    }
};
