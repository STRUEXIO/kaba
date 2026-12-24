# Contributing

Use Node.js 22 and pnpm 10.28.0. Run pnpm install --frozen-lockfile, pnpm --filter @kaba/shared build, pnpm -r typecheck, pnpm -r test and pnpm -r build. Write new comments and tests in English. Use fictional data.

Server integration tests require KABA_TEST_DATABASE_URL pointing to an isolated disposable PostgreSQL instance. Tests drop and recreate schemas. Never point them at production or shared databases.

Review changes to SOURCE.txt and the dependency inventory. Contributions must be available under AGPL-3.0-only.
