# Test Suite

Tests use the Node.js built-in test runner on Node.js 26, matching `.nvmrc`
and CI. Chai provides assertions for the original storage tests; Testcontainers
starts LocalStack for service integration tests.

## Commands

```bash
npm test                  # All tests that do not require Docker
npm run test:unit         # Storage and validation unit tests
npm run test:integration  # HTTP integration tests, with LocalStack suites skipped
npm run test:s3           # LocalStack storage and full application tests (Docker)
npm run test:all          # All tests, including LocalStack (Docker)
```

The suite covers upstream upload validation, path containment, atomic metadata
writes, bucket locks, and one-time download claims, together with S3 multipart
uploads, buffered resume offsets, validation errors, signed URLs, download
streams, ranges, archives, and full application transfers.

CI enables `PSITRANSFER_TEST_S3=1` so the LocalStack suites run on master pushes
and pull requests. The test image is pinned to LocalStack 4.10.0.

See [CI](../.github/workflows/ci.yaml), the [test guide](../tests/README.md), and
[storage notes](../lib/stores/README.md) for configuration and limitations.
