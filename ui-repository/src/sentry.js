import * as Sentry from "@sentry/vue";

export const { setUser } = Sentry;

export function initSentry({ app, service, dsn, environment }) {
    // Sentry rethrows component errors unless the app already has a handler
    app.config.errorHandler = (error) => console.error(error);

    Sentry.init({
        app,
        dsn,
        // nginx strips /api before the API sees the request
        tunnel: { basePath: "/api" },
        environment,
        release: `nyingarn@${__APP_VERSION__}`,
        initialScope: { tags: { service } },
    });
}
