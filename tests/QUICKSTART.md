# Quick Test Reference

Use Node.js 26, matching `.nvmrc`, and install dependencies with `npm ci`.

```bash
npm test                  # Tests without Docker
npm run test:unit         # Unit tests
npm run test:integration  # HTTP integration tests without LocalStack
npm run test:s3           # LocalStack storage and application tests (Docker)
npm run test:all          # Complete suite, including LocalStack (Docker)
```

## Local Application Testing

```bash
docker-compose -f docker-compose.test.yml up
```

- Filesystem application: http://localhost:3000
- S3 application: http://localhost:3001
- LocalStack: http://localhost:4566

LocalStack is pinned to 4.10.0. CI runs the complete suite on Node.js 26 for
master pushes and pull requests; see [the workflow](../.github/workflows/ci.yaml).

The suite includes filesystem and S3 storage, multipart buffering, resume
offsets, upload limits, concurrent writes, path containment, atomic metadata,
ordinary and one-time downloads, ranges, and archives.

For setup and limitations, see [the test guide](README.md) and
[storage notes](../lib/stores/README.md).
