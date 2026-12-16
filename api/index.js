import("regenerator-runtime");

import models from "./src/models/index.js";
import { demandAuthenticatedUser } from "./src/common/middleware.js";
import { loadConfiguration } from "./src/common/configuration.js";
import { log } from "./src/common/logger.js";
import {
    captureException,
    flush,
    initSentry,
    reportRequestErrors,
} from "./src/common/sentry.js";
import { setupRoutes as setupBaseRoutes } from "./src/routes/base.js";
import { setupRoutes as setupAdminRoutes } from "./src/routes/admin.js";
import { setupRoutes as setupAuthRoutes } from "./src/routes/auth.js";
import { setupRoutes as setupCollectionRoutes } from "./src/routes/collection.js";
import { setupRoutes as setupDescriboRoutes } from "./src/routes/describo.js";
import { setupRoutes as setupItemRoutes } from "./src/routes/item.js";
import { setupRoutes as setupLogRoutes } from "./src/routes/logs.js";
import { setupRoutes as setupSearchRoutes } from "./src/routes/search.js";
import { setupRoutes as setupUserRoutes } from "./src/routes/user.js";
import { setupRoutes as setupDataRoutes } from "./src/routes/data/index.js";
import { setupRoutes as setupPublishRoutes } from "./src/routes/publish.js";
import { setupRoutes as setupRepositoryRoutes } from "./src/routes/repository.js";
import rabbit from "foo-foo-mq";
import { Mailer } from "./src/common/email.js";

import Fastify from "fastify";
import fastifyCompress from "@fastify/compress";
import cors from "@fastify/cors";
import fastifySensible from "@fastify/sensible";
import fastifyIO from "fastify-socket.io";
import fastifyTusS3Plugin from "@paradisec-platform/fastify-tus-s3-plugin";

initSentry({ service: "api" });

const envToLogger = {
    development: {
        transport: {
            target: "@fastify/one-line-logger",
            // target: "pino-pretty",
            // options: { ignore: "reqId,req.hostname,req.remoteAddress,req.remotePort" },
        },
    },
    // development: true,
    production: true,
    test: false,
};
const fastify = Fastify({
    logger: envToLogger[process.env.NODE_ENV],
    bodyLimit: 256 * 1024 * 1024,
    keepAliveTimeout: 0,
});

main();
async function main() {
    let configuration;
    try {
        configuration = await loadConfiguration();
    } catch (error) {
        log.error(`Unable to load the configuration - stopping now: ${error.message}`);
        process.exit(1);
    }

    await fastify.register(cors, {
        origin: "*",
        methods: ["OPTIONS", "GET", "HEAD", "PATCH", "POST", "DELETE"],
        allowedHeaders: [
            "content-type",
            "upload-length",
            "content-length",
            "upload-offset",
            "upload-expires",
            "location",
            "upload-metadata",
            "tus-resumable",
            "tus-version",
            "tus-max-size",
            "tus-extension",
        ],
        exposedHeaders: [
            "content-type",
            "upload-length",
            "content-length",
            "upload-offset",
            "upload-expires",
            "location",
            "upload-metadata",
            "tus-resumable",
            "tus-version",
            "tus-max-size",
            "tus-extension",
        ],
    });
    reportRequestErrors(fastify);
    fastify.register(fastifySensible);
    fastify.register(fastifyIO);
    fastify.register(fastifyCompress);

    // register the TUS handler
    fastify.register((fastify, options, done) => {
        fastify.addHook("preHandler", demandAuthenticatedUser);

        fastify.register(fastifyTusS3Plugin, {
            awsAccessKeyId: configuration.api.services.s3.awsAccessKeyId,
            awsSecretAccessKey: configuration.api.services.s3.awsSecretAccessKey,
            region: configuration.api.services.s3.region,
            endpoint: configuration.api.services.s3.endpointUrl,
            forcePathStyle: configuration.api.services.s3.forcePathStyle,
            cachePath: "./.cache",
            uploadRoutePath: "/files",
            defaultUploadExpiration: { hours: 6 },
        });
        done();
    });

    fastify.addHook("onRequest", async (req, res) => {
        configuration = await loadConfiguration();
        req.io = fastify.io;
        req.session = {
            configuration,
        };
        global.testing = req.headers.testing;
    });
    fastify.addHook("onReady", async () => {
        await Promise.all([setupEmail({ configuration }), models.sequelize.sync()]);
        const rabbit = await initialiseRabbit({ configuration });
        fastify.decorate("models", models);
        fastify.decorate("rabbit", rabbit);
    });
    fastify.register(setupBaseRoutes);
    fastify.register(setupAdminRoutes);
    fastify.register(setupAuthRoutes);
    fastify.register(setupCollectionRoutes);
    fastify.register(setupDescriboRoutes);
    fastify.register(setupItemRoutes);
    fastify.register(setupLogRoutes);
    fastify.register(setupSearchRoutes);
    fastify.register(setupUserRoutes);
    fastify.register(setupDataRoutes);
    fastify.register(setupPublishRoutes);
    fastify.register(setupRepositoryRoutes);

    fastify.listen({ port: 8080, host: "0.0.0.0" }, async function (err, address) {
        if (err) {
            fastify.log.error(err);
            captureException(err);
            await flush(2000);
            process.exit(1);
        }
    });
}

async function initialiseRabbit({ configuration }) {
    await rabbit.configure({
        connection: {
            name: "default",
            user: configuration.api.services.rabbit.user,
            pass: configuration.api.services.rabbit.pass,
            host: configuration.api.services.rabbit.host,
            port: configuration.api.services.rabbit.port,
            vhost: "%2f",
            replyQueue: "customReplyQueue",
        },
        exchanges: configuration.api.services.rabbit.exchanges,
        queues: configuration.api.services.rabbit.queues,
        bindings: configuration.api.services.rabbit.bindings,
    });
    return rabbit;
}

async function setupEmail({ configuration }) {
    const mailer = new Mailer(configuration.api.smtp);
    await mailer.compileTemplates();
    try {
        await mailer.verifyConnection();
    } catch (error) {
        log.error(`Unable to connect to the SMTP server: ${error.message}`);
    }
}
