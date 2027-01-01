import { defineConfig } from 'vitest/config';

// RDtool vitest configuration.
//
// Default environment is `node` (fastest). Tests that need a real DOM use the
// per-file directive:
//   // @vitest-environment jsdom
// jsdom is installed as a devDep so the env is available everywhere without
// per-test setup. See tests/media-jsdom.test.mjs for the first such test.
export default defineConfig({
    test: {
        // DOM tests declare `// @vitest-environment jsdom` in the test file.
        // Keep the default node environment fast and avoid Vitest's deprecated
        // environmentMatchGlobs configuration.
        environment: 'node'
    }
});
