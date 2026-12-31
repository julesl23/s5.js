import { defineConfig } from 'vitest/config';

const exclude = [
  '**/node_modules/**',
  '**/dist/**',
  '**/test/mocked/**'  // Exclude mock tests by default
];
const indexd = 'test/indexd/**/*.test.ts';
const schedules = 'test/indexd/schedules/**/*.test.ts';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./vitest.setup.ts'],
    exclude,
    // One group after the other. The indexd tests keep every core busy for minutes, and the tests
    // of the first group that measure real time would fail beside them.
    projects: [
      { extends: true, test: { name: 's5', exclude: [...exclude, indexd], sequence: { groupOrder: 0 } } },
      { extends: true, test: { name: 'indexd', include: [indexd], exclude: [...exclude, schedules], sequence: { groupOrder: 1 } } },
      { extends: true, test: { name: 'schedules', include: [schedules], sequence: { groupOrder: 2 } } }
    ]
  },
});
