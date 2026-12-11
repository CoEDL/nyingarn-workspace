import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { viteCommonjs } from "@originjs/vite-plugin-commonjs";

const GA_MEASUREMENT_ID = "G-H1MKNZ08SQ";

const googleAnalytics = {
    name: "google-analytics",
    apply: "build",
    transformIndexHtml: () => [
        {
            tag: "script",
            attrs: {
                async: true,
                src: `https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`,
            },
            injectTo: "head",
        },
        {
            tag: "script",
            children: `window.dataLayer = window.dataLayer || [];
function gtag() { dataLayer.push(arguments); }
gtag("js", new Date());
gtag("config", "${GA_MEASUREMENT_ID}");`,
            injectTo: "head",
        },
    ],
};

// https://vitejs.dev/config/
export default defineConfig({
    server: {
        host: "0.0.0.0",
        port: "9000",
    },
    plugins: [vue(), viteCommonjs(), googleAnalytics],
});
