import "regenerator-runtime";
import http from "http";
import zlib from "zlib";
import Fastify from "fastify";
import fastifySensible from "@fastify/sensible";
import * as Sentry from "@sentry/node";
import { captureException, flush, initSentry, reportRequestErrors, setUser } from "./sentry.js";

// Sentry sends the source lines around an error, so keep the literal away from them
const documentText = ["some", "words"].join(" ");

describe("Test reporting errors to Sentry", () => {
    const originalEnv = { ...process.env };
    let sentry;
    let fastify;
    let address;
    let received = [];
    let forwardedFor;

    beforeAll(async () => {
        sentry = http.createServer((req, res) => {
            const chunks = [];
            forwardedFor = req.headers["x-forwarded-for"];
            req.on("data", (chunk) => chunks.push(chunk));
            req.on("end", () => {
                let body = Buffer.concat(chunks);
                if (req.headers["content-encoding"] === "gzip") body = zlib.gunzipSync(body);
                received.push(body.toString());
                res.end("{}");
            });
        });
        await new Promise((resolve) => sentry.listen(0, "127.0.0.1", resolve));
        process.env.SENTRY_DSN = `http://key@127.0.0.1:${sentry.address().port}/1`;
        initSentry({ service: "api" });

        fastify = Fastify();
        reportRequestErrors(fastify);
        fastify.register(fastifySensible);
        fastify.post("/throws", async (req) => {
            const transcription = req.body.document;
            setUser({ id: "user-1", email: "person@example.com" });
            console.log("Saving", { transcription });
            throw new Error("Something broke");
        });
        fastify.post("/handled", async (req, res) => {
            captureException(new Error("The original error"));
            return res.internalServerError();
        });
        fastify.post("/not-found", async (req, res) => res.notFound());
        address = await fastify.listen({ port: 0, host: "127.0.0.1" });
    });
    beforeEach(() => {
        received = [];
    });
    afterAll(async () => {
        await Sentry.close();
        await fastify.close();
        await new Promise((resolve) => sentry.close(resolve));
        process.env = originalEnv;
    });

    async function post(path) {
        const response = await fetch(`${address}${path}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: "Bearer a-session-token",
                referer: "https://workspace.example.com/otp/a-login-code",
            },
            body: JSON.stringify({ document: documentText }),
        });
        await flush(2000);
        return response;
    }

    function events() {
        return received
            .flatMap((envelope) => envelope.split("\n"))
            .filter(Boolean)
            .map((line) => JSON.parse(line))
            .filter((item) => item.exception);
    }

    test("it should report who hit an error, where, and the data involved", async () => {
        const response = await post("/throws");
        expect(response.status).toEqual(500);

        const [event, ...others] = events();
        expect(others).toEqual([]);
        expect(event.exception.values[0].value).toEqual("Something broke");
        expect(event.tags.service).toEqual("api");
        expect(event.user).toMatchObject({ id: "user-1", email: "person@example.com" });
        expect(event.request.url).toEqual(`${address}/throws`);

        expect(JSON.stringify(event.request.data)).toContain(documentText);
    });
    test("it should report only the original error when a handler returns a 500", async () => {
        const response = await post("/handled");
        expect(response.status).toEqual(500);
        expect(events().map((e) => e.exception.values[0].value)).toEqual(["The original error"]);
    });
    test("it should not report client errors", async () => {
        const response = await post("/not-found");
        expect(response.status).toEqual(404);
        expect(events()).toEqual([]);
    });
    test("it should pass on the UIs' reports with the visitor's address", async () => {
        const dsn = process.env.SENTRY_DSN;
        const response = await fetch(`${address}${Sentry.getTunnelPath(dsn)}`, {
            method: "POST",
            headers: { "x-forwarded-for": "203.0.113.7" },
            body: [{ dsn }, { type: "event" }, { exception: { values: [{ value: "In the browser" }] } }]
                .map((line) => JSON.stringify(line))
                .join("\n"),
        });
        expect(response.status).toEqual(200);
        expect(events().map((e) => e.exception.values[0].value)).toEqual(["In the browser"]);
        expect(forwardedFor).toEqual("203.0.113.7");
    });
    test("it should report the XML service's JSON errors with their details", async () => {
        captureException({
            name: "UnexpectedXSLTError",
            message: "An unexpected error occurred",
            code: "some-code",
            cause: { source: documentText },
        });
        await flush(2000);
        const [event] = events();
        expect(event.exception.values[0]).toMatchObject({
            type: "UnexpectedXSLTError",
            value: "An unexpected error occurred",
        });
        expect(event.extra.error).toMatchObject({
            code: "some-code",
            cause: { source: documentText },
        });
    });
});
