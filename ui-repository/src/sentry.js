import * as Sentry from "@sentry/vue";

export const { setUser } = Sentry;

// Login links have the one-time code in the URL
const redact = (url) => url?.replace(/\/otp\/[^/?#]+/g, "/otp/[redacted]");

export function initSentry({ app, service, dsn, environment }) {
    // Sentry rethrows component errors unless the app already has a handler
    app.config.errorHandler = (error) => console.error(error);

    Sentry.init({
        app,
        dsn,
        environment,
        release: `nyingarn@${__APP_VERSION__}`,
        initialScope: { tags: { service } },
        // Props and bodies can hold transcriptions and metadata, which must not leave the repository
        attachProps: false,
        dataCollection: { httpBodies: [] },
        beforeBreadcrumb(breadcrumb) {
            if (breadcrumb.category === "console") delete breadcrumb.data;
            const { data } = breadcrumb;
            for (const key of ["url", "from", "to"]) {
                if (data?.[key]) data[key] = redact(data[key]);
            }
            return breadcrumb;
        },
        beforeSend(event) {
            const { request } = event;
            if (request) {
                request.url = redact(request.url);
                if (request.headers?.Referer) request.headers.Referer = redact(request.headers.Referer);
            }
            event.transaction = redact(event.transaction);
            return event;
        },
    });
}
