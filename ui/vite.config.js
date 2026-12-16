import { defineConfig } from "vite";
import packageJson from "./package.json";
import vue from "@vitejs/plugin-vue";
import { viteCommonjs } from "@originjs/vite-plugin-commonjs";

// https://vitejs.dev/config/
export default defineConfig({
    define: {
        __APP_VERSION__: JSON.stringify(packageJson.version),
    },
    build: {
        // Served publicly so Sentry can fetch them; the code is open source
        sourcemap: true,
    },
    server: {
        host: "0.0.0.0",
        port: "9000",
    },
    plugins: [vue(), viteCommonjs()],
});
