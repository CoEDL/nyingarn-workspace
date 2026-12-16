import { defineConfig } from "vite";
import packageJson from "./package.json";
import vue from "@vitejs/plugin-vue";
import AutoImport from "unplugin-auto-import/vite";
import Components from "unplugin-vue-components/vite";
import { ElementPlusResolver } from "unplugin-vue-components/resolvers";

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
    plugins: [
        vue(),
        // ...
        AutoImport({
            resolvers: [ElementPlusResolver()],
        }),
        Components({
            resolvers: [ElementPlusResolver()],
        }),
    ],
    optimizeDeps: {
        include: ["element-plus", "lodash", "@describo/crate-builder-component", "ajv"],
    },
});
