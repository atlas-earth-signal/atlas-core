# earth-signal-core

[日本語](README.md) | [English](README.en.md)

A foundation library for disaster and infrastructure information. It
provides event types, SQLite storage, severity assessment, aggregation
and deduplication, and fingerprint / identity checks.

## Quick start

```sh
npm install @atlas-earth-signal/earth-signal-core
```

```ts
import {parseConfig, Store} from '@atlas-earth-signal/earth-signal-core';

const config = parseConfig(process.env);
const store = new Store(config.dbPath, {
  incidentDedup: config.incidentDedup,
});
```

## Configuration

The defaults from `parseConfig` are on the safe side: listening is
loopback only (`127.0.0.1:8787`), delivery is dry-run, earthquake early
warnings on the public surface are summary-only (display fields only),
and the compatibility API and Discord bot are disabled. The full list
of environment variables and their defaults lives in `src/config.ts`,
which is the source of truth.

## Development

```sh
npm ci
npm run verify
```

Node.js 22 or later is required.

Dependency updates and rollback: see [docs/dependencies.md](docs/dependencies.en.md).

## License

MIT License (see `LICENSE`).
