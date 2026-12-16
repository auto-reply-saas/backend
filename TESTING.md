# Backend tests

Run `npm run typecheck` to check both application and test code, then
`npm run test:unit` for service-free regressions. The integration suite requires
dedicated PostgreSQL (with pgvector) and Redis. Test config refuses to use the
app's URLs and checks configuration before constructing Prisma or Redis clients.

In the backend directory, start the **disposable** stack with
`docker compose -p ai-reply-test -f docker-compose.test.yml up -d --wait`.
Do not use tunnels or forwarding to application services. Put these test
values in your shell before running `npm test`:

    TEST_DATABASE_URL=postgresql://test:test@127.0.0.1:55432/omnichannel_inbox_test?schema=public
    TEST_REDIS_URL=redis://127.0.0.1:56379/1

Keep normal application URLs separate; the test guard compares them. Supply
the other required environment variables using non-production placeholders
for the mocked providers. Use a different, dedicated port and database name
if the test ports or database name are already used by the application.

Prisma's standalone CLI does not use the application's test guard. Before
running migrations, explicitly verify that the target is the disposable
container above. In a separate shell, set DATABASE_URL to the exact disposable
URL above and run `npx prisma migrate deploy`. Do not change the application
.env file or run this against the app database. Then run `npm test` in the
first shell. The test BullMQ prefix is `bull-test`; the dedicated Redis
instance also isolates Pub/Sub and non-BullMQ keys.
