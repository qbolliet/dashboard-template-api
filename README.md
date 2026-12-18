# GraphQL DuckLake API

[![Build Image](https://github.com/qbolliet/dashboard-template-api/actions/workflows/build-image.yml/badge.svg)](https://github.com/qbolliet/dashboard-template-api/actions/workflows/build-image.yml)
[![Test](https://github.com/qbolliet/dashboard-template-api/actions/workflows/test.yml/badge.svg)](https://github.com/qbolliet/dashboard-template-api/actions/workflows/test.yml)
[![Deploy Documentation](https://github.com/qbolliet/dashboard-template-api/actions/workflows/docs.yml/badge.svg)](https://github.com/qbolliet/dashboard-template-api/actions/workflows/docs.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

A production-ready **GraphQL API template** that connects to one or more [DuckLake](https://ducklake.select/) databases and exposes their content through a unified, read-only endpoint.

**[Full documentation →](https://qbolliet.github.io/dashboard-template-api/)** — [API & Data](https://qbolliet.github.io/dashboard-template-api/) (GraphQL reference, export, data dictionary) and [Toolbox](https://qbolliet.github.io/dashboard-template-api/toolbox/) (setup, deployment, architecture, code reference)

---

## Key properties

|                    |                                                           |
| ------------------ | --------------------------------------------------------- |
| **Authentication** | None — fully public                                       |
| **Operations**     | Read-only (no mutations)                                  |
| **Bulk export**    | `GET \| POST /api/export` — Arrow · CSV · Parquet         |
| **Protection**     | Rate limiting · complexity limits · depth limits          |
| **Stack**          | Apollo Server 5 · DuckDB · Express 5 · Redis · TypeScript |

Whole datasets are exported over REST rather than paginated through GraphQL: `GET /api/export?catalog=…&schema=…&format=arrow|csv|parquet` streams the fact table with its types preserved. It uses the same filter tree as GraphQL (sent as a JSON body with `POST /api/export` when it is too long for a URL) and has its own row ceiling, beyond which the response is refused or explicitly truncated with a resume cursor, per-IP concurrency limit and timeout. See the [bulk export guide](https://qbolliet.github.io/dashboard-template-api/api-guide/export).

The API is intentionally unauthenticated. It is designed to be deployed behind a reverse proxy with network-level access control. All catalogs are opened in read-only mode. Rate limiting, query depth and complexity limits, and identifier validation protect against abuse (filter values are bound parameters).

---

## Quick start

```bash
git clone https://github.com/qbolliet/dashboard-template-api
cd dashboard-template-api
cp .env.example .env          # set DuckLake paths and Redis URL
npm install
npm run dev                   # → http://localhost:4000/graphql
```

---

## npm scripts

| Script                    | Description                                   |
| ------------------------- | --------------------------------------------- |
| `npm run dev`             | Development server with auto-reload           |
| `npm run build`           | Compile TypeScript → `dist/`                  |
| `npm run start:prod`      | Run compiled output                           |
| `npm run lint`            | ESLint                                        |
| `npm run format`          | Prettier                                      |
| `npm run test:setup`      | Load test fixtures                            |
| `npm test`                | Run Jest test suite                           |
| `npm run test:coverage`   | Tests with coverage report                    |
| `npm run schema:generate` | Regenerate the versioned SDL `schema.graphql` |
| `npm run schema:check`    | Fail if `schema.graphql` is stale             |
| `npm run schema:diff`     | Diff the SDL against the last release         |

---

## Deployment

The API is published as a public OCI image and ships with a Helm chart for Kubernetes.

**Image** (GitHub Container Registry):

```bash
docker pull ghcr.io/qbolliet/dashboard-template-api:latest
```

**Helm** (chart published on every release tag, as a Helm repository and as an OCI artifact):

```bash
helm repo add dta https://raw.githubusercontent.com/qbolliet/dashboard-template-api/gh-pages-charts/
helm install api dta/dashboard-template-api -f values.prod.yaml

# or, from the OCI registry
helm install api oci://ghcr.io/qbolliet/charts/dashboard-template-api --version <chart version> -f values.prod.yaml
```

The full deployment guide — Dockerfile internals, `values.yaml` reference, ingress + TLS, autoscaling, and how to invalidate the Redis cache from an external updater — lives at:

- [Deployment overview](https://qbolliet.github.io/dashboard-template-api/toolbox/deployment/overview)
- [Docker](https://qbolliet.github.io/dashboard-template-api/toolbox/deployment/docker)
- [Kubernetes & Helm](https://qbolliet.github.io/dashboard-template-api/toolbox/deployment/kubernetes-helm)
- [Data refresh](https://qbolliet.github.io/dashboard-template-api/toolbox/deployment/data-refresh)

---

## Repository structure

```
dashboard-template-api/
├── src/
│   ├── index.ts              # Entry point
│   ├── server.ts             # Apollo Server + Express setup
│   ├── db/                   # DuckDB connection and pool
│   ├── schema/
│   │   ├── typedefs/         # GraphQL type definitions
│   │   └── resolvers/        # Query resolvers
│   ├── generated/            # Resolver types generated from schema.graphql (codegen)
│   ├── loaders/              # DataLoader implementations
│   ├── export/               # REST bulk export (Arrow / CSV / Parquet)
│   ├── security/             # Rate limiter, complexity, depth, CORS
│   ├── cache/                # Redis cache helpers
│   └── utils/                # Config loader, logger, utilities
├── config/
│   ├── api.yaml              # Port, CORS, pagination, timeouts
│   ├── database.yaml         # Connection pool, routing and S3 (catalogs: <NAME>_* env vars)
│   ├── security.yaml         # Rate limits, complexity, depth
│   ├── cache.yaml            # Redis connection and TTL
│   └── logging.yaml          # Log levels and transports
├── tests/
│   ├── setup/                # Jest setup and DI container
│   ├── unit/                 # Unit tests mirroring src/
│   └── integration/          # End-to-end GraphQL tests
├── docs-site/                # Docusaurus docs: API & Data site + Toolbox site
├── codegen.ts                # GraphQL Code Generator config (src/generated/)
├── schema.graphql            # Versioned GraphQL SDL (the API contract)
├── scripts/                  # Database update handler
├── docs/                     # Additional operational docs
├── helm/                     # Helm chart for Kubernetes deployment
│   └── dashboard-template-api/
└── Dockerfile                # Multi-stage production image
```

---

## Documentation

The documentation is published as two sites at **https://qbolliet.github.io/dashboard-template-api/**:

**API & Data** (root) — specific to a deployment:

- [API guide](https://qbolliet.github.io/dashboard-template-api/api-guide/overview) — all queries with parameters and examples
- [Bulk export](https://qbolliet.github.io/dashboard-template-api/api-guide/export) — `GET | POST /api/export` in Arrow, CSV or Parquet
- [Consuming the API in TypeScript](https://qbolliet.github.io/dashboard-template-api/typescript-client) — GraphQL Code Generator setup for clients
- [Data dictionary](https://qbolliet.github.io/dashboard-template-api/data-dictionary) — columns, labels and hierarchies of every served dataset (generated from the API)
- [GraphQL reference](https://qbolliet.github.io/dashboard-template-api/graphql-api/graphql-api) and [Schema explorer](https://qbolliet.github.io/dashboard-template-api/schema) — interactive GraphQL Voyager

**Toolbox** ([`/toolbox/`](https://qbolliet.github.io/dashboard-template-api/toolbox/)) — reusable from one project to another:

- [Getting started](https://qbolliet.github.io/dashboard-template-api/toolbox/getting-started/installation) — installation, configuration, running tests
- [Configuration reference](https://qbolliet.github.io/dashboard-template-api/toolbox/configuration/overview) — every YAML key documented
- [Architecture](https://qbolliet.github.io/dashboard-template-api/toolbox/architecture/overview) — security layers, caching, data loading
- [API versioning](https://qbolliet.github.io/dashboard-template-api/toolbox/api-versioning) and [code reference](https://qbolliet.github.io/dashboard-template-api/toolbox/code-reference/)

To build the docs locally (see [Building the documentation](https://qbolliet.github.io/dashboard-template-api/toolbox/getting-started/building-the-docs)):

```bash
npm install && npm --prefix docs-site install
npm run test:setup                # test catalogs, for the data dictionary
npm run docs:build:test-api       # both sites, dictionary from the test API → docs-site/build/site/
npm --prefix docs-site run serve
```

---

## License

MIT — see [LICENSE](LICENSE).
