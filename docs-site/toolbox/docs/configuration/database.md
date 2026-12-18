---
title: database.yaml
sidebar_position: 3
---

# `config/database.yaml`

Defines the DuckLake catalogs the API serves and the connection pool settings.

## Catalogs

The file declares no catalog: they all come from the environment. Each
`<NAME>_CATALOG_TYPE` variable declares the catalog `<name>` (lower-cased), and
only the declared catalogs are served. The API refuses to start without any.

| Variable                                              | Description                                                                                                                                                                                              |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<NAME>_CATALOG_TYPE`                                 | `file` (a `.ducklake` file) or `postgres` (a catalog updated live by an external writer)                                                                                                                 |
| `<NAME>_DATA_PATH`                                    | Data directory or `s3://` prefix of the Parquet files. Required                                                                                                                                          |
| `<NAME>_CATALOG_PATH`                                 | Path to the `.ducklake` file (`file` catalogs)                                                                                                                                                           |
| `<NAME>_READ_ONLY`                                    | `true` by default; should stay so in production                                                                                                                                                          |
| `<NAME>_SCHEMAS`                                      | Optional allow-list of the schemas to serve. Empty or absent (the default): every schema of the catalog is served. Otherwise a JSON list; the first element is the default when a request omits `schema` |
| `<NAME>_PG_HOST` / `_PG_PORT` / `_PG_DATABASE`        | Postgres server holding the catalog (`postgres` catalogs; port `5432` by default)                                                                                                                        |
| `<NAME>_PG_USER` / `_PG_PASSWORD`                     | Credentials of the read role, kept in a DuckDB secret and never logged                                                                                                                                   |
| `<NAME>_AWS_ACCESS_KEY_ID` / `_AWS_SECRET_ACCESS_KEY` | Optional, set together: S3 credentials of this catalog's `s3://` paths only, instead of the global ones                                                                                                  |

### Adding a catalog

Set its variables (in `.env` locally, in a values file with the
[Helm chart](../deployment/kubernetes-helm#plugging-in-a-project)) and restart the server:

```dotenv
TRADE_CATALOG_TYPE=file
TRADE_CATALOG_PATH=./data/trade.ducklake
TRADE_DATA_PATH=./data/trade_data/
```

### Multi-schema catalogs

A catalog can host **one or several schemas**. By default the API serves all of
them: nothing has to be declared, and a schema added to the catalog by the
updater is served by every pod within one freshness probe interval (a dropped one
disappears the same way), without any call. `SCHEMAS` is only an allow-list, for a
catalog that holds schemas you do not want to expose.

```dotenv
TRADE_SCHEMAS=["main", "staging"] # optional; 'main' is then the default
```

**Nested schemas** (DuckLake 1.1, e.g. `CREATE SCHEMA lake.sales.europe`) are named by
their full path, levels joined with a dot: `sales.europe`, in `<NAME>_SCHEMAS` as in the `schema`
argument of the queries. A qualified table name reads the catalog before the first dot,
the table after the last one and the schema in between (`"lake"."sales"."europe"."fact_table"`).
A parent schema that only holds other schemas (`sales`) is discovered like any schema, and
refused by the version guard as long as it has no `dataset_metadata`. A flat schema whose
own name contains a dot (`CREATE SCHEMA lake."a.b"`) is read as a nested path and cannot be
served.

How the API treats `SCHEMAS`:

1. **At startup and at every reload** the API queries `duckdb_schemas()` on the live
   DuckLake instance to discover what each catalog actually exposes. The
   freshness probe runs the same query on its own instance and applies the same
   reconciliation: when the result differs from the served list, the pod reloads.
2. If `SCHEMAS` is **absent or empty** (the default: an unset `<NAME>_SCHEMAS`
   variable is the same as an empty one), the discovered list is adopted: `main`
   first, which makes it the default schema, then the others alphabetically
   (falls back to `["main"]` when discovery returns nothing).
3. If `SCHEMAS` is **set**, it acts as an **allow-list**: only the
   intersection (configured ∩ discovered) is exposed. Configured-but-missing
   schemas trigger a warning in the logs and are simply ignored at runtime.
4. Whatever the list, `getCatalogs` only exposes the schemas whose
   `dataset_metadata.schema_version` is supported. A schema in another format, or
   without a `dataset_metadata` table, is **warned about in the logs when the
   catalog is attached** and left out of `getCatalogs`; a query that targets it
   explicitly fails with `SCHEMA_VERSION_UNSUPPORTED` (rather than "unknown
   schema"). The default schema of a catalog is its first supported schema.

Routing in resolvers:

- GraphQL argument: `getFactTable(catalog: "default", schema: "staging") { … }`
- HTTP header: `X-Schema-ID: staging` (paired with `X-Catalog-ID`)
- The schema argument is validated against the per-catalog allow-list — an
  unknown schema returns a `GraphQLError` with the list of allowed values.

Reload semantics: after every reload — automatic (catalog freshness probe),
`POST /api/catalog/reload` or `POST /api/catalog/reload/{name}` — the discovery
query is re-run, the allow-list is re-reconciled and the data versions are
re-read. No restart needed.

## Routing

```yaml
CATALOG_ROUTING:
  DEFAULT_CATALOG: ${DEFAULT_CATALOG:-default}
  ALLOWED_CATALOGS: ${ALLOWED_CATALOGS:-}
  ALLOW_CROSS_CATALOG_QUERIES: ${ALLOW_CROSS_CATALOG_QUERIES:-false}
```

| Key                           | Default                | Description                                                                                                      |
| ----------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `DEFAULT_CATALOG`             | `default`              | Catalog used when no `catalog` argument or header is provided                                                    |
| `ALLOWED_CATALOGS`            | every declared catalog | Whitelist of catalog IDs that can be queried. Empty or absent: all the declared catalogs; a JSON list narrows it |
| `ALLOW_CROSS_CATALOG_QUERIES` | `false`                | Enable `compareFacts` / `compareAggregatedFacts`                                                                 |

:::tip
Set `ALLOW_CROSS_CATALOG_QUERIES=true` to enable the cross-catalog comparison queries.
:::

## Connection pool

```yaml
DATABASE:
  POOL:
    MAX_CONNECTIONS: ${DB_MAX_CONNECTIONS:-5}
    ACQUIRE_TIMEOUT: ${DB_ACQUIRE_TIMEOUT:-60000}
    POOL_RETRY_DELAY: ${DB_POOL_RETRY_DELAY:-500}
```

| Key                | Default     | Description                                                 |
| ------------------ | ----------- | ----------------------------------------------------------- |
| `MAX_CONNECTIONS`  | `5`         | Hard cap on open DuckDB connections of the shared pool      |
| `ACQUIRE_TIMEOUT`  | `60 000 ms` | Maximum wait in the FIFO queue for a connection             |
| `POOL_RETRY_DELAY` | `500 ms`    | Polling interval of the drain that follows a catalog reload |

Acquisition does not poll: a caller that finds the pool full joins a FIFO
queue and receives the next released connection directly. The queue length
and the acquisition waits are reported under `database` in `/metrics`
(`waiting`, `acquire.waitMs.{avg,p95,max}`, `acquire.timeouts`).

## Catalog freshness

```yaml
CATALOG_FRESHNESS:
  ENABLED: ${CATALOG_FRESHNESS_ENABLED:-true}
  INTERVAL_MS: ${CATALOG_FRESHNESS_INTERVAL_MS:-60000}
```

| Key           | Default     | Description                                                                                                   |
| ------------- | ----------- | ------------------------------------------------------------------------------------------------------------- |
| `ENABLED`     | `true`      | Each pod probes its catalogs and reloads itself when `dataset_metadata.updated_at` or the schema list changed |
| `INTERVAL_MS` | `60 000 ms` | Interval between two probes: the maximum delay before a pod sees an update (plus reload)                      |

With the probe enabled, a catalog update reaches every replica without any call from the
updater, and the Redis keys switch to the new data version. Disable it only for a single
replica that is reloaded explicitly. See [Data refresh](../deployment/data-refresh).

## S3 storage (optional)

```yaml
S3:
  ENABLED: ${S3_ENABLED:-false}
  ACCESS_KEY: ${AWS_ACCESS_KEY_ID:-}
  SECRET_KEY: ${AWS_SECRET_ACCESS_KEY:-}
  REGION: ${AWS_REGION:-eu-west-1}
  ENDPOINT: ${S3_ENDPOINT:-}
```

Set `S3_ENABLED=true` to enable DuckDB's S3 extension for reading data files hosted in object storage.
