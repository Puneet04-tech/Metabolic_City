export default {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/unit/**/*.test.js'],
  setupFilesAfterEnv: [],
  testTimeout: 30000,
  // testRunner omitted — Jest 30 defaults to an absolute path that doesn't work
  // in this environment. Leaving it out avoids the validation error.
};
