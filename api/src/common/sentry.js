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
        includeLocalVariables: true,
        integrations: (defaults) => [
            // Fastify errors go through reportRequestErrors
            ...defaults.filter(({ name }) => name !== "Fastify"),
            // The default mode keeps the process alive, so docker would never restart it
            Sentry.onUnhandledRejectionIntegration({ mode: "strict" }),
            // Receives the UIs' reports, which ad blockers would stop going straight to Sentry
            Sentry.serveTunnelIntegration(),
        ],
    });
}

export function captureException(error, context) {
    if (error instanceof Error) return Sentry.captureException(error, context);

    // The XML service's errors are plain JSON
    const { name = "Error", message, code, xsltModule, xsltLineNr } = error ?? {};
    const wrapped = new Error(message ?? "Non-error thrown");
    wrapped.name = name;
    return Sentry.captureException(wrapped, {
        ...context,
        extra: { ...context?.extra, error },
        fingerprint: [name, `${code}`, `${xsltModule}`, `${xsltLineNr}`],
    });
}

export function reportRequestErrors(fastify) {
    fastify.addHook("onError", async (req, res, error) => {
        // res.internalServerError() and friends set `expose`; their handlers report the original error
        if ((error.statusCode ?? 500) >= 500 && !("expose" in error)) captureException(error);
    });
}
