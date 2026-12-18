---
title: Kubernetes & Helm
sidebar_position: 3
---

# Kubernetes & Helm

The repository ships a Helm chart at `helm/dashboard-template-api/` that provisions:

- The API `Deployment` with HPA, PDB, ingress, security context, probes
- Optional in-cluster Redis (Bitnami sub-chart)
- A `ConfigMap` for non-secret env, a `Secret` for application secrets
- A `ServiceAccount` (no token mount), `Service` (ClusterIP)

## Add the chart repo

The chart is published on every release tag (`v*.*.*`):

```bash
helm repo add dta https://raw.githubusercontent.com/qbolliet/dashboard-template-api/gh-pages-charts/
helm repo update
helm search repo dta
```

The same chart is also published as an OCI artifact on GHCR, with the same version as the release tag. No `helm repo add` is needed:

```bash
helm install api oci://ghcr.io/qbolliet/charts/dashboard-template-api --version <chart version> -f values.prod.yaml
```

Argo CD reads this registry with `repoURL: ghcr.io/qbolliet/charts` (no `oci://` prefix), `chart: dashboard-template-api` and `targetRevision: '<chart version>'`.

You can also install directly from the source tree (clone the repo, then `helm install api ./helm/dashboard-template-api`).

## Install

Create a `values.prod.yaml` with your overrides (everything not specified falls back to chart defaults):

```yaml
# values.prod.yaml
image:
  tag: '1.0.0' # pin to a released version; avoid :latest in production

ingress:
  enabled: true
  className: nginx
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod
  hosts:
    - host: api.mydomain.org
      paths:
        - path: /
          pathType: Prefix
  tls:
    - secretName: api-tls
      hosts:
        - api.mydomain.org

config:
  DEFAULT_CATALOG: default
  AWS_REGION: eu-west-1
  TRUSTED_PROXIES: '["10.0.0.0/8"]'
  CORS_ORIGINS: '["https://qbolliet.github.io"]' # one origin per frontend querying the API

# Declare each DuckLake catalog under `catalogs.<name>`. The chart renders one
# block of <NAME>_CATALOG_TYPE / _CATALOG_PATH / _DATA_PATH / _READ_ONLY /
# _SCHEMAS env vars per entry into the ConfigMap. See "Multiple catalogs" below.
catalogs:
  default:
    type: file
    path: s3://prod-bucket/default.ducklake
    dataPath: s3://prod-bucket/default_data/
    readOnly: true
    schemas: '["main"]'

# Application secrets — production should reference an externally-managed Secret
secrets:
  existingSecret: api-secrets # populated by ExternalSecrets / SealedSecrets / sops

resources:
  requests: { cpu: 250m, memory: 512Mi }
  limits: { cpu: 1000m, memory: 1Gi }

autoscaling:
  enabled: true
  minReplicas: 2
  maxReplicas: 6
  targetCPUUtilizationPercentage: 70
```

The external Secret (named `api-secrets` above) must contain at minimum:

| Key                     | Value                                  |
| ----------------------- | -------------------------------------- |
| `AWS_ACCESS_KEY_ID`     | S3 access key                          |
| `AWS_SECRET_ACCESS_KEY` | S3 secret key                          |
| `S3_ENDPOINT`           | S3 endpoint URL (empty for AWS)        |
| `ADMIN_API_KEY`         | Long random string for admin endpoints |

Install:

```bash
helm install api dta/dashboard-template-api \
  --namespace dta --create-namespace \
  -f values.prod.yaml
```

## Verify

```bash
kubectl --namespace dta rollout status deploy/api
kubectl --namespace dta get pods -l app.kubernetes.io/name=dashboard-template-api

# Without ingress, port-forward for a smoke test
kubectl --namespace dta port-forward svc/api 4000:80
curl http://localhost:4000/ready
```

## Rolling updates and shutdown

On `SIGTERM` the API stops accepting requests, lets in-flight requests and exports finish, then closes the pool and Redis (see [graceful shutdown](../architecture/overview.md#graceful-shutdown)). Two values must stay consistent, and the chart refuses to render otherwise:

| Value                           | Default | Role                                                              |
| ------------------------------- | ------- | ----------------------------------------------------------------- |
| `terminationGracePeriodSeconds` | `60`    | Delay before the kubelet's `SIGKILL`                              |
| `config.SHUTDOWN_TIMEOUT_MS`    | `50000` | Budget of the API's shutdown; must be below the line above × 1000 |

Raise both together to let longer exports finish during a rollout. `/metrics` needs `ADMIN_API_KEY` (header `x-admin-key`) or a caller listed in `config.METRICS_ALLOWED_IPS`.

## Upgrade & rollback

```bash
# upgrade to a new chart or app version
helm upgrade api dta/dashboard-template-api -n dta -f values.prod.yaml

# inspect history
helm history api -n dta

# roll back
helm rollback api <revision> -n dta
```

### After a code deployment, flush the cache

Redis keys are versioned by the data each pod serves, not by the code. A release that changes the content of a response for the same arguments would keep being served from Redis until the TTL expires. Once the rollout has finished, flush the cache:

```bash
kubectl rollout status deployment/api -n dta

# from inside the cluster (Service DNS), with the admin key
curl -X POST -H "x-admin-key: $ADMIN_API_KEY" http://api:80/api/cache/invalidate-all
```

Call it after `kubectl rollout status` returns, not during the rollout: the old pods are still running and would write their entries again. See [Caching](../architecture/caching#after-a-code-deployment).

A `checksum/config` and `checksum/secret` annotation on the pod template ensures pods restart whenever the ConfigMap or chart-managed Secret changes — no manual restart needed.

## Multiple catalogs

Each entry under `catalogs:` produces a block of env vars in the rendered
ConfigMap, prefixed by the catalog name in **upper-case**:

```yaml
catalogs:
  default:
    type: file
    path: s3://prod-bucket/default.ducklake
    dataPath: s3://prod-bucket/default_data/
    readOnly: true
    schemas: '["main", "staging"]'
  macroeconomics:
    type: file
    path: s3://prod-bucket/macroeconomics.ducklake
    dataPath: s3://prod-bucket/macroeconomics_data/
    readOnly: true
    schemas: '["main"]'
  internal:
    type: postgres
    dataPath: s3://prod-bucket/internal_data/
    readOnly: true
    schemas: '["main"]'
    postgres:
      host: pg.internal
      port: 5432
      database: catalog_db

config:
  DEFAULT_CATALOG: default
  ALLOWED_CATALOGS: '["default", "macroeconomics", "internal"]'

# Each Postgres catalog reads the Secret of its own read role
# (`postgres.existingSecret`, see below).
```

The catalogs declared under `catalogs:` are the only ones the API serves. The
chart renders the following env vars per catalog: `<NAME_UPPER>_CATALOG_TYPE`,
`<NAME>_CATALOG_PATH`, `<NAME>_DATA_PATH`, `<NAME>_READ_ONLY`, `<NAME>_SCHEMAS`.
Postgres catalogs additionally render `<NAME>_PG_HOST`, `<NAME>_PG_PORT`,
`<NAME>_PG_DATABASE` (in the ConfigMap) and receive `<NAME>_PG_USER`,
`<NAME>_PG_PASSWORD` from a Secret.

`schemas` is an optional JSON-encoded allow-list of DuckLake schemas. When unset the
variable is not rendered and the API serves every schema of the catalog, discovered
at startup and at each reload (`main` first, so it is the default). When set, the
first element is the default when a request omits the `schema` argument.

### Credentials of a catalog

| Mode                      | Values                                    | Secret keys                                                   |
| ------------------------- | ----------------------------------------- | ------------------------------------------------------------- |
| Own Secret (recommended)  | `catalogs.<name>.postgres.existingSecret` | `username` / `password`, renamed by `userKey` / `passwordKey` |
| Application Secret        | `secrets.existingSecret`                  | `<NAME>_PG_USER` / `<NAME>_PG_PASSWORD`                       |
| Chart-rendered (dev only) | `secrets.postgresCatalogs.<name>`         | none: `user` and `password` are written in the values         |

A catalog uses one mode: the rendering fails when `postgres.existingSecret` and
`secrets.postgresCatalogs.<name>` are both set. The chart cannot look into an
external application Secret: when it also carries `<NAME>_PG_USER`, the catalog's
own Secret wins.

The rendering also fails when a catalog name is not made of lower-case letters,
digits and underscores, or when `config.DEFAULT_CATALOG` names no declared catalog.

## Plugging in a project

Connecting a project to the API takes one values file. The chart, the image and
the files of the other projects stay untouched. This works for any DuckLake
catalog following the data contract (each served schema holds `fact_table`,
`metadata` and `dataset_metadata`, with a supported `schema_version`), whatever
tool writes it.

### 1. Create the read role of the project

The API only reads. In the Postgres database holding the DuckLake catalog:

```sql
CREATE ROLE trade_reader LOGIN PASSWORD 'change-me';
GRANT CONNECT ON DATABASE trade_analysis TO trade_reader;
-- connected to the trade_analysis database; DuckLake keeps its tables in "public" by default
GRANT USAGE ON SCHEMA public TO trade_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO trade_reader;
-- tables the writer creates later (replace trade_writer with its role)
ALTER DEFAULT PRIVILEGES FOR ROLE trade_writer IN SCHEMA public
  GRANT SELECT ON TABLES TO trade_reader;
```

Store its credentials in a Secret of the API's namespace. The keys `username` and
`password` are those of a `kubernetes.io/basic-auth` Secret, which operators such
as CloudNativePG use for their roles:

```bash
kubectl -n dta create secret generic trade-reader \
  --type=kubernetes.io/basic-auth \
  --from-literal=username=trade_reader \
  --from-literal=password="$PASSWORD"
```

### 2. Write the values file of the project

```yaml
# projects/trade_analysis.yaml
catalogs:
  trade_analysis: # catalog name in the API
    type: postgres
    dataPath: s3://my-bucket/trade_analysis/
    postgres:
      host: pg-rw
      database: trade_analysis
      existingSecret: trade-reader
```

- Keep only `catalogs.<name>` entries in this file: any other key would override
  the installation or another project.
- Give each catalog a name of its own. Helm merges the files map by map, so two
  files using the same name are merged without any error, the last one winning.
- Leave `schemas` out: every conformant schema is discovered, including those
  published later.
- Keys other than `username` / `password`: set `postgres.userKey` and
  `postgres.passwordKey`.

The S3 keys of the application Secret serve every catalog. A project whose files
need other keys adds its own Secret (they apply to its `s3://` paths only, with
the global region and endpoint; each catalog needs a prefix of its own):

```yaml
catalogs:
  trade_analysis:
    s3:
      existingSecret: trade-s3
      # accessKeyIdKey: AWS_ACCESS_KEY_ID
      # secretAccessKeyKey: AWS_SECRET_ACCESS_KEY
```

### 3. Deploy

The installation has its own file, which removes the example catalog of the chart
and names the default catalog among those of the projects:

```yaml
# values.instance.yaml
config:
  DEFAULT_CATALOG: trade_analysis
catalogs:
  default: null
secrets:
  existingSecret: api-secrets
```

#### With Helm alone

```bash
helm upgrade --install api dta/dashboard-template-api -n dta \
  -f values.instance.yaml \
  -f projects/trade_analysis.yaml \
  -f projects/forecast.yaml
```

Pass every project file at each upgrade: a catalog whose file is left out is removed.

#### With ArgoCD

Keep these files in a git repository and list them in one Application, the chart
coming from its repository (ArgoCD 2.6 or later, multiple sources). Adding a
project is committing its file and adding one line to `valueFiles`.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: api
  namespace: argocd
spec:
  project: default
  destination:
    server: https://kubernetes.default.svc
    namespace: dta
  sources:
    - repoURL: https://raw.githubusercontent.com/qbolliet/dashboard-template-api/gh-pages-charts/
      chart: dashboard-template-api
      targetRevision: '<chart version>'
      helm:
        releaseName: api
        valueFiles:
          - $values/values.instance.yaml
          - $values/projects/trade_analysis.yaml
          - $values/projects/forecast.yaml
    - repoURL: https://github.com/<org>/<deployment-repo>.git
      targetRevision: main
      ref: values
  # The Redis sub-chart draws a new password at each rendering: keep the first one
  ignoreDifferences:
    - kind: Secret
      name: api-redis
      jsonPointers:
        - /data/redis-password
    - group: apps
      kind: StatefulSet
      name: api-redis-master
      jsonPointers:
        - /spec/template/metadata/annotations/checksum~1secret
  syncPolicy:
    syncOptions:
      - RespectIgnoreDifferences=true
```

### 4. Check

```bash
kubectl -n dta rollout status deploy/api-dashboard-template-api
curl https://api.mydomain.org/graphql -H 'content-type: application/json' \
  -d '{"query":"{ getCatalogs { id schemas { name } } }"}'
```

The pods read the Secrets at startup: after rotating a password, run
`kubectl -n dta rollout restart deploy/api-dashboard-template-api`.

## Redis: in-chart vs external

By default `redis.enabled: true` provisions a Redis master via the Bitnami sub-chart. The password is auto-generated and stored in `<release>-redis` (key `redis-password`); the API reads it via `valueFrom`. Persistence is enabled on an 8 GiB PVC.

For a managed Redis (AWS ElastiCache, Aiven, Upstash, etc.):

```yaml
redis:
  enabled: false

config:
  REDIS_HOST: my-redis.example.com
  REDIS_PORT: '6379'

secrets:
  data:
    # ...other secrets...
    REDIS_PASSWORD: '...'
```

## TLS via cert-manager

The chart sets `cert-manager.io/cluster-issuer: letsencrypt-prod` annotation by default. You need a working `ClusterIssuer`:

```yaml
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata: { name: letsencrypt-prod }
spec:
  acme:
    server: https://acme-v02.api.letsencrypt.org/directory
    email: ops@mydomain.org
    privateKeySecretRef: { name: letsencrypt-prod }
    solvers:
      - http01: { ingress: { class: nginx } }
```

## Autoscaling

The HPA targets 70% CPU utilization between 2 and 6 replicas by default. Tune via:

```yaml
autoscaling:
  minReplicas: 3
  maxReplicas: 12
  targetCPUUtilizationPercentage: 60
  targetMemoryUtilizationPercentage: 75 # optional
```

Each replica opens its own DuckDB connection pool, so memory grows roughly linearly with replicas. Adjust resource requests/limits accordingly.

## Image registry & pull secrets

The image is public on GHCR — no `imagePullSecrets` needed. To pull from a private mirror:

```yaml
image:
  repository: registry.mycompany.com/dta-api
  tag: '1.0.0'

imagePullSecrets:
  - name: registry-mycompany
```

## Uninstall

```bash
helm uninstall api -n dta
kubectl delete namespace dta   # if you also want to drop persistent volumes
```
