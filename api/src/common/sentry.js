import * as Sentry from "@sentry/node";
import packageJson from "../../package.json" with { type: "json" };

export const { flush, setUser } = Sentry;

export function initSentry({ service }) {
    if (!process.env.SENTRY_DSN) return;

    Sentry.init({
        dsn: process.env.SENTRY_DSN,
        environment: process.env.NYINGARN_ENV,
        release: `nyingarn@${packageJson.version}`,
        initialScope: { tags: { service } },
        // These can hold transcriptions and metadata, which must not leave the repository
        dataCollection: {
            httpBodies: [],
            databaseQueryData: false,
            stackFrameVariables: false,
        },
        integrations: (defaults) => [
            // Fastify errors go through reportRequestErrors
            ...defaults.filter(({ name }) => name !== "Fastify"),
            // The default mode keeps the process alive, so docker would never restart it
            Sentry.onUnhandledRejectionIntegration({ mode: "strict" }),
        ],
        beforeBreadcrumb: redactLogs,
        beforeSend: redactEvent,
    });
}

export function captureException(error, context) {
    if (error instanceof Error) return Sentry.captureException(error, context);

    // The XML service's errors are plain JSON, with a `cause` that can quote the document
    const { name = "Error", message, code, xsltModule, xsltLineNr } = error ?? {};
    const wrapped = new Error(message ?? "Non-error thrown");
    wrapped.name = name;
    return Sentry.captureException(wrapped, {
        ...context,
        extra: { ...context?.extra, code, xsltModule, xsltLineNr },
        fingerprint: [name, `${code}`, `${xsltModule}`, `${xsltLineNr}`],
    });
}

export function reportRequestErrors(fastify) {
    fastify.addHook("onError", async (req, res, error) => {
        // res.internalServerError() and friends set `expose`; their handlers report the original error
        if ((error.statusCode ?? 500) >= 500 && !("expose" in error)) captureException(error);
    });
}

// Elasticsearch errors quote the value that failed to index
function redactFieldValue(message) {
    return message?.replace(/Preview of field's value[\s\S]*/, "Preview of field's value: [redacted]");
}

function redactLogs(breadcrumb) {
    if (breadcrumb.category === "console") {
        breadcrumb.message = redactFieldValue(breadcrumb.message);
        // Logged Elasticsearch errors include the document being indexed
        delete breadcrumb.data;
    }
    return breadcrumb;
}

function redactEvent(event) {
    for (const exception of event.exception?.values ?? []) {
        exception.value = redactFieldValue(exception.value);
    }
    // The login page's URL, sent as the referer, has the one-time code in it
    const headers = event.request?.headers;
    if (headers?.referer) {
        headers.referer = headers.referer.replace(/\/otp\/[^/?#]+/, "/otp/[redacted]");
    }
    return event;
}
