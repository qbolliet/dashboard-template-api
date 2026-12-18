// Importation des modules
import { DuckDBInstance, DuckDBConnection, DuckDBResult, Json } from '@duckdb/node-api';
import { config } from '../utils/config-loader.js';
import { quoteIdent, SCHEMA_PATHS_CTE } from '../utils/identifiers.js';
import { computeExtents, jsonValueConverter } from './json-conversion.js';
import type { ColumnExtent } from './json-conversion.js';
import { createContextLogger } from '../utils/logger.js';

// ─── Interfaces ───────────────────────────────────────────────────────────────

/** Postgres connection used by a Postgres-backed DuckLake catalog. */
export interface PostgresConnection {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

/** S3 credentials proper to one catalog. */
export interface S3Credentials {
  accessKey: string;
  secretKey: string;
}

/** DuckLake catalog entry to attach to the shared DuckDB instance. */
export interface CatalogEntry {
  alias: string;
  readOnly: boolean;
  /** Catalog source: static `.ducklake` file or Postgres-backed catalog. */
  type: 'file' | 'postgres';
  /** Path to the `.ducklake` file (local path or remote URI). Set when type is 'file'. */
  path?: string;
  /** Data directory/URI for Parquet files (local path or s3:// URI). */
  dataPath?: string;
  /** Postgres connection. Set when type is 'postgres'. */
  postgres?: PostgresConnection;
  /** Credentials for this catalog's own S3 files, instead of the global ones. */
  s3?: S3Credentials;
}

/** Configuration for the DuckDB connection pool. */
export interface PoolConfig {
  catalogs: CatalogEntry[];
  maxConnections: number;
  acquireTimeout: number;
  /** Polling interval (ms) of the drain that follows a reload. */
  retryDelay: number;
  /** Max wait (ms) for in-flight requests to drain on reload before force-close. */
  drainTimeout?: number;
}

/** Query result with column metadata, intended for D3 visualization. */
export interface WithMetadataResult {
  columns: string[];
  /** DuckDB types of the columns, same order (e.g. HUGEINT for a SUM of BIGINT). */
  columnTypes: string[];
  data: Record<string, Json>[];
  metadata: {
    count: number;
    /** Bounds of the page: numbers for numeric columns, ISO strings for date/timestamp ones. */
    extents: Record<string, ColumnExtent>;
  };
}

/** Acquisition counters and wait durations of the pool, exposed in /metrics. */
export interface AcquireStats {
  /** Acquisitions served since start. */
  total: number;
  /** Acquisitions that had to wait in the queue. */
  queued: number;
  /** Queued acquisitions rejected after `acquireTimeout`. */
  timeouts: number;
  /** Queued acquisitions cancelled by their caller's signal. */
  aborted: number;
  /** Wait before getting a connection, over the last served acquisitions. */
  waitMs: { avg: number; p95: number; max: number; samples: number };
}

/** Pool statistics returned by {@link DuckDBPool.getStats}. */
export interface PoolStats {
  available: number;
  using: number;
  total: number;
  /** Connections being opened (slots already reserved). */
  creating: number;
  /** Acquisitions waiting in the FIFO queue. */
  waiting: number;
  maxConnections: number;
  attachedCatalogs: string[];
  acquire: AcquireStats;
}

/** Connection wrapper exposing DuckDB query methods. */
export interface ConnectionWrapper {
  instance: DuckDBInstance;
  conn: DuckDBConnection;
  inUse: boolean;
  all: (query: string, params?: unknown[]) => Promise<Record<string, Json>[]>;
  getAsJsonArray: (query: string, params?: unknown[]) => Promise<Json[][]>;
  getWithMetadata: (query: string, params?: unknown[]) => Promise<WithMetadataResult>;
  exec: (query: string) => Promise<void>;
  close: () => Promise<void>;
}

// ─── Helpers SQL (purs, testables sans BD) ──────────────────────────────────────

/** SQL string escaping: double single quotes to prevent injection. */
export const escapeSqlString = (v: string | undefined | null): string =>
  (v ?? '').replace(/'/g, "''");

// Bornes des entiers liés via bindInteger (INTEGER DuckDB, 32 bits signé)
const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

/**
 * Binds a single parameter to a prepared statement, choosing the DuckDB type
 * from the JavaScript value.
 *
 * Integers within the signed 32-bit range are bound as INTEGER; larger safe
 * integers and bigint values are bound as BIGINT so they are not truncated.
 *
 * @param prepared - The prepared statement to bind to.
 * @param param - The value to bind.
 * @param paramIndex - 1-based parameter index.
 */
// Liaison d'un paramètre de requête préparée selon son type JavaScript
export const bindParam = (
  prepared: Awaited<ReturnType<DuckDBConnection['prepare']>>,
  param: unknown,
  paramIndex: number,
): void => {
  if (param === null || param === undefined) {
    prepared.bindNull(paramIndex);
  } else if (typeof param === 'string') {
    prepared.bindVarchar(paramIndex, param);
  } else if (typeof param === 'number') {
    if (Number.isInteger(param) && param >= INT32_MIN && param <= INT32_MAX) {
      prepared.bindInteger(paramIndex, param);
    } else if (Number.isSafeInteger(param)) {
      // Entier au-delà de 2^31 : liaison en BIGINT pour éviter la troncature
      prepared.bindBigInt(paramIndex, BigInt(param));
    } else {
      prepared.bindDouble(paramIndex, param);
    }
  } else if (typeof param === 'bigint') {
    prepared.bindBigInt(paramIndex, param);
  } else if (typeof param === 'boolean') {
    prepared.bindBoolean(paramIndex, param);
  } else {
    // Conversion en string pour les types complexes
    prepared.bindVarchar(paramIndex, String(param));
  }
};

/**
 * Runs a statement, binding the parameters when there are any.
 *
 * @param connection - DuckDB connection to run on.
 * @param query - SQL statement to execute.
 * @param params - Positional parameters of a prepared statement.
 * @returns The DuckDB result, not yet read.
 */
// Exécution d'une requête, préparée si elle porte des paramètres
const runQuery = async (
  connection: DuckDBConnection,
  query: string,
  params: unknown[],
): Promise<DuckDBResult> => {
  if (params.length === 0) return connection.run(query);
  const prepared = await connection.prepare(query);
  params.forEach((param, i) => bindParam(prepared, param, i + 1));
  return prepared.run();
};

/** Sanitize an alias into a safe SQL secret-name suffix ([a-zA-Z0-9_]). */
const sanitizeSecretSuffix = (alias: string): string => alias.replace(/[^a-zA-Z0-9_]/g, '_');

/**
 * Build the SQL statements that attach a single DuckLake catalog.
 *
 * Pure function (no I/O) so it can be unit-tested without a live database.
 * For Postgres catalogs, the first statement creates a `TYPE postgres` secret so
 * that user/password never appear in the ATTACH connection string (which is
 * logged): the string carries only db/host/port and DuckDB resolves credentials
 * from the secret.
 *
 * @param catalog - The catalog entry to attach.
 * @returns Ordered SQL statements to execute (secret creation, then ATTACH).
 */
export const buildCatalogSql = (catalog: CatalogEntry): string[] => {
  // Options communes de l'ATTACH (chemin de données + lecture seule)
  const options: string[] = [];
  if (catalog.dataPath) {
    options.push(`DATA_PATH '${escapeSqlString(catalog.dataPath)}'`);
    options.push('OVERRIDE_DATA_PATH TRUE');
  }
  if (catalog.readOnly) {
    options.push('READ_ONLY');
  }
  const optionClause = options.length > 0 ? ` (${options.join(', ')})` : '';

  // Catalogue adossé à Postgres : secret d'identifiants + ATTACH sans secret
  if (catalog.type === 'postgres') {
    const pg = catalog.postgres;
    if (!pg) {
      throw new Error(`Postgres catalog '${catalog.alias}' is missing connection settings.`);
    }
    const secretName = `_api_pg_${sanitizeSecretSuffix(catalog.alias)}`;
    const secretSql =
      `CREATE OR REPLACE SECRET ${secretName} (` +
      `TYPE postgres, ` +
      `HOST '${escapeSqlString(pg.host)}', ` +
      `PORT ${pg.port}, ` +
      `DATABASE '${escapeSqlString(pg.database)}', ` +
      `USER '${escapeSqlString(pg.user)}', ` +
      `PASSWORD '${escapeSqlString(pg.password)}')`;
    // Chaîne de connexion sans identifiants (résolus via le secret ci-dessus)
    const connStr = `postgres:dbname=${pg.database} host=${pg.host} port=${pg.port}`;
    const attachSql = `ATTACH 'ducklake:${escapeSqlString(connStr)}' AS ${quoteIdent(catalog.alias)}${optionClause}`;
    return [secretSql, attachSql];
  }

  // Catalogue fichier (.ducklake) — comportement historique
  return [
    `ATTACH 'ducklake:${escapeSqlString(catalog.path ?? '')}' AS ${quoteIdent(catalog.alias)}${optionClause}`,
  ];
};

// URI servie par les secrets S3 de DuckDB
const S3_URI_PATTERN = /^s3[an]?:\/\//i;

/**
 * Lists the options of an S3 secret.
 *
 * The region and endpoint are the global ones.
 *
 * @param keys - Key id and secret of the secret.
 * @param scope - URI prefixes the secret is limited to; none: every S3 URI.
 * @returns The options of a `CREATE SECRET` statement, joined.
 */
// Options d'un secret S3, communes au secret global et aux secrets par catalogue
const s3SecretOptions = (keys: Partial<S3Credentials>, scope: string[] = []): string => {
  const parts: string[] = [
    `TYPE S3`,
    `REGION '${escapeSqlString(config.S3?.REGION ?? 'eu-west-1')}'`,
  ];
  if (keys.accessKey) {
    parts.push(`KEY_ID '${escapeSqlString(keys.accessKey)}'`);
  }
  if (keys.secretKey) {
    parts.push(`SECRET '${escapeSqlString(keys.secretKey)}'`);
  }
  if (config.S3?.ENDPOINT) {
    parts.push(`ENDPOINT '${escapeSqlString(config.S3.ENDPOINT)}'`);
  }
  if (scope.length > 0) {
    parts.push(`SCOPE (${scope.map((uri) => `'${escapeSqlString(uri)}'`).join(', ')})`);
  }
  return parts.join(', ');
};

/**
 * Builds the S3 secret of a catalog that has its own credentials.
 *
 * The secret is scoped to the catalog's S3 URIs (data path and catalog file):
 * DuckDB picks, for each file, the secret with the longest matching scope, so
 * these credentials win over the global ones for this catalog only.
 *
 * @param catalog - A catalog carrying `s3` credentials.
 * @returns The `CREATE SECRET` statement.
 * @throws {Error} If the catalog has no S3 URI to scope the secret to.
 */
export const buildCatalogS3SecretSql = (catalog: CatalogEntry): string => {
  const scope = [catalog.dataPath, catalog.path].filter((uri): uri is string =>
    Boolean(uri && S3_URI_PATTERN.test(uri)),
  );
  if (scope.length === 0) {
    throw new Error(`Catalog '${catalog.alias}' has S3 credentials but no s3:// path.`);
  }
  const secretName = `_api_s3_${sanitizeSecretSuffix(catalog.alias)}`;
  return `CREATE OR REPLACE SECRET ${secretName} (${s3SecretOptions(catalog.s3 ?? {}, scope)});`;
};

/**
 * Create an in-memory DuckDB instance configured to attach DuckLake catalogs.
 *
 * Loads ducklake, creates the S3 secrets (the global one when S3 is enabled,
 * one per catalog carrying its own credentials) and loads the
 * postgres extension when a catalog needs it — everything an ATTACH of the
 * given catalogs requires, but no ATTACH itself. Shared by the pool (which then
 * attaches the catalogs for serving) and the freshness probe (which attaches
 * them on a throw-away instance to read the latest state).
 *
 * @param catalogs - Catalogs the instance will attach (decides the extensions and secrets).
 * @returns A configured instance with no catalog attached.
 * @throws {Error} If an extension cannot be loaded or the secret cannot be created.
 */
export const createConfiguredInstance = async (
  catalogs: CatalogEntry[],
): Promise<DuckDBInstance> => {
  // Création d'une instance DuckDB en mémoire
  const instance = await DuckDBInstance.create(':memory:');
  const conn = await instance.connect();

  try {
    // Chargement de ducklake
    await conn.run('LOAD ducklake;');

    // Support S3 : httpfs si S3 est activé ou qu'un catalogue a ses identifiants
    const ownS3 = catalogs.filter((c) => c.s3);
    if (config.S3?.ENABLED || ownS3.length > 0) {
      await conn.run('INSTALL httpfs FROM core; LOAD httpfs;');
    }
    if (config.S3?.ENABLED) {
      const global = { accessKey: config.S3.ACCESS_KEY, secretKey: config.S3.SECRET_KEY };
      await conn.run(`CREATE OR REPLACE SECRET _api_s3 (${s3SecretOptions(global)});`);
    }
    for (const catalog of ownS3) {
      await conn.run(buildCatalogS3SecretSql(catalog));
    }

    // Support Postgres : chargement de l'extension si au moins un catalogue l'utilise
    if (catalogs.some((c) => c.type === 'postgres')) {
      await conn.run('INSTALL postgres FROM core; LOAD postgres;');
    }
  } catch (error) {
    // Instance à moitié configurée : fermeture avant de propager l'erreur
    conn.closeSync();
    instance.closeSync();
    throw error;
  }
  conn.closeSync();

  return instance;
};

/**
 * Lists the schemas of attached catalogs, nested ones by their full path.
 *
 * One query on `duckdb_schemas()` through {@link SCHEMA_PATHS_CTE}, filtering
 * out the engine's internal schemas: a nested schema comes back as
 * `sales.europe`, its parent `sales` as a schema of its own. It only reads the
 * DuckLake catalog metadata loaded by the ATTACH, never a data file. Shared by
 * the pool (schema discovery on the live instance) and the freshness probe
 * (the same discovery on its throw-away instance, under the probe aliases).
 *
 * @param conn - Connection of an instance where the catalogs are attached.
 * @param aliases - Catalog aliases to report; other catalogs are ignored.
 * @returns Map alias → schemas, in engine order, without duplicates; a catalog
 *   with no schema gets an empty array (the caller decides the fallback).
 * @throws {Error} If the query fails.
 */
export const listCatalogSchemas = async (
  conn: DuckDBConnection,
  aliases: string[],
): Promise<Record<string, string[]>> => {
  const result = await conn.run(
    `${SCHEMA_PATHS_CTE}
     SELECT database_name AS catalog_name, schema_path AS schema_name
     FROM schema_paths
     WHERE parent_oid IS NULL AND schema_path NOT IN ('information_schema', 'pg_catalog')`,
  );
  const rows = await result.getRowObjectsJson();

  // Initialisation à liste vide pour chaque catalogue demandé
  const discovered: Record<string, string[]> = {};
  for (const alias of aliases) {
    discovered[alias] = [];
  }

  // Agrégation des schémas par catalogue (sans doublons, ordre stable)
  for (const row of rows) {
    const catalog = row['catalog_name'] as string | null;
    const schema = row['schema_name'] as string | null;
    if (!catalog || !schema) continue;
    if (!(catalog in discovered)) continue;
    if (!discovered[catalog].includes(schema)) {
      discovered[catalog].push(schema);
    }
  }

  return discovered;
};

// ─── Classe DuckDBPool ────────────────────────────────────────────────────────

/** Acquisition waiting in the FIFO queue for a connection to be handed over. */
interface Waiter {
  resolve: (connection: ConnectionWrapper) => void;
  reject: (error: unknown) => void;
  /** Date.now() at enqueue, for the wait metric. */
  enqueuedAt: number;
  /** Removes the acquisition timer and the abort listener. */
  cleanup: () => void;
}

// Nombre de durées d'attente conservées pour les métriques (fenêtre glissante)
const MAX_WAIT_SAMPLES = 1000;

/**
 * Connection pool for DuckDB with multi-catalog DuckLake support.
 * Manages a single shared DuckDB in-memory instance to which all configured
 * DuckLake catalogs are attached under distinct aliases, enabling cross-catalog
 * SQL queries (e.g. SELECT * FROM project_a.main.fact_table).
 *
 * Example:
 *   const pool = new DuckDBPool({
 *     catalogs: [
 *       { type: 'file', path: '/abs/a.ducklake', alias: 'project_a', readOnly: true, dataPath: '/abs/data/a/' },
 *       { type: 'file', path: '/abs/b.ducklake', alias: 'project_b', readOnly: true, dataPath: '/abs/data/b/' }
 *     ],
 *     maxConnections: 5,
 *     acquireTimeout: 10000,
 *     retryDelay: 50
 *   });
 *   const conn = await pool.acquire();
 *   const rows = await conn.all('SELECT * FROM project_a.main.fact_table');
 *   pool.release(conn);
 */
class DuckDBPool {
  private readonly poolConfig: PoolConfig;
  pool: ConnectionWrapper[];
  readonly maxConnections: number;
  private readonly acquireTimeout: number;
  private readonly retryDelay: number;
  readonly catalogs: CatalogEntry[];
  private instance: DuckDBInstance | null;
  private instancePromise: Promise<DuckDBInstance> | null;
  // Connexions de l'ancienne instance en cours de drainage après un reload
  private draining: ConnectionWrapper[];
  // Garde anti-concurrence pour reload() (déduplique les appels simultanés)
  private reloadPromise: Promise<void> | null;
  // Gardes anti-concurrence par catalogue pour reloadOne() (un verrou par alias)
  private readonly reloadOnePromises: Map<string, Promise<void>>;
  // Délai max d'attente du drainage des requêtes en vol avant fermeture forcée.
  // Doit dépasser le plus long timeout de requête (cf. API.TIMEOUTS, max 15s).
  private readonly drainTimeout: number;
  // Drainage de l'instance retirée par le dernier reload (résolu une fois fermée)
  private lastDrain: Promise<void>;
  // Créneaux réservés pour des connexions en cours d'ouverture (comptés dans la capacité)
  private creating: number;
  // File FIFO des acquisitions en attente d'une connexion
  private readonly waiters: Waiter[];
  // Compteurs et durées d'attente des acquisitions (métriques)
  private readonly acquireCounters: Omit<AcquireStats, 'waitMs'>;
  private readonly waitSamples: number[];

  /**
   * Creates a pool; the DuckDB instance is created lazily, by the first `acquire()`.
   *
   * @param poolConfig - Pool size, timeouts and the catalogs to attach.
   */
  constructor(poolConfig: PoolConfig) {
    // Stockage de la configuration du pool
    this.poolConfig = poolConfig;
    // Ensemble de connexions actives
    this.pool = [];
    // Nombre maximal de connexions simultanées
    this.maxConnections = poolConfig.maxConnections;
    // Timeout pour l'acquisition de la connexion
    this.acquireTimeout = poolConfig.acquireTimeout;
    // Intervalle de sondage du drainage après un reload (l'acquisition ne sonde pas)
    this.retryDelay = poolConfig.retryDelay;
    // Liste des catalogues DuckLake à attacher
    this.catalogs = poolConfig.catalogs ?? [];
    // Instance DuckDB partagée par toutes les connexions du pool
    this.instance = null;
    // Promise de garde pour éviter les initialisations concurrentes (lazy singleton)
    this.instancePromise = null;
    // Ensemble des connexions de l'ancienne instance en attente de fermeture
    this.draining = [];
    // Garde de reload en cours
    this.reloadPromise = null;
    // Gardes de reload par catalogue (vide au départ)
    this.reloadOnePromises = new Map();
    // Délai de drainage configurable (défaut 30s, > timeout max de requête)
    this.drainTimeout = poolConfig.drainTimeout ?? 30000;
    // Aucun drainage en cours au départ
    this.lastDrain = Promise.resolve();
    // Aucune connexion en ouverture, file vide, compteurs à zéro
    this.creating = 0;
    this.waiters = [];
    this.acquireCounters = { total: 0, queued: 0, timeouts: 0, aborted: 0 };
    this.waitSamples = [];
  }

  /**
   * Build a fresh DuckDB instance with all DuckLake catalogs attached.
   * Pure factory: does not mutate pool state, so a failure here leaves any
   * currently-serving instance untouched (used by both lazy init and reload).
   *
   * @returns A newly created DuckDB instance with every catalog attached.
   */
  private async buildInstance(): Promise<DuckDBInstance> {
    // Instance configurée (extensions, secrets) sans catalogue attaché
    const instance = await createConfiguredInstance(this.catalogs);
    const conn = await instance.connect();

    try {
      // Attachement de chaque catalogue DuckLake (fichier ou Postgres)
      for (const catalog of this.catalogs) {
        for (const statement of buildCatalogSql(catalog)) {
          await conn.run(statement);
        }
      }
    } catch (error) {
      // Instance inutilisable : fermeture avant de propager l'erreur
      conn.closeSync();
      instance.closeSync();
      throw error;
    }
    conn.closeSync();

    return instance;
  }

  /**
   * Initialize the single shared DuckDB instance and attach all DuckLake catalogs.
   * Uses a lazy singleton pattern: safe to call multiple times from concurrent
   * acquire() calls — the first call initializes, subsequent calls wait on the
   * same Promise.
   *
   * @returns The shared DuckDB instance.
   */
  async initializeInstance(): Promise<DuckDBInstance> {
    // Retour immédiat si l'instance est déjà prête
    if (this.instance) return this.instance;
    // Réutilisation de la Promise en cours si l'initialisation est déjà démarrée
    if (this.instancePromise) return this.instancePromise;

    // Démarrage de l'initialisation unique
    this.instancePromise = (async (): Promise<DuckDBInstance> => {
      try {
        const instance = await this.buildInstance();
        // Stockage de l'instance pour les appels suivants
        this.instance = instance;
        return instance;
      } catch (error) {
        // Réinitialisation de la garde pour autoriser une nouvelle tentative
        // (sinon une Promise rejetée serait mise en cache et casserait le pool)
        this.instancePromise = null;
        throw error;
      }
    })();

    return this.instancePromise;
  }

  /**
   * Rebuild the shared instance against the latest catalog state on disk / S3.
   *
   * Used after an external process refreshes the DuckLake catalogs: the running
   * pool keeps serving the snapshot it attached at startup, so a reload is needed
   * to pick up new data without restarting the pod.
   *
   * Zero-interruption strategy:
   *  1. Build the new instance first — if it fails (S3 down, corrupt catalog),
   *     the old instance keeps serving and the error propagates to the caller.
   *  2. Atomically swap it in so new acquisitions use the fresh catalog.
   *  3. Drain and close the old instance in the background, letting in-flight
   *     requests finish on a clean per-request boundary.
   *
   * Resolves only once the new instance is ready, so callers can safely sequence
   * a cache invalidation afterwards.
   */
  async reload(): Promise<void> {
    // Déduplication des reloads concurrents
    if (this.reloadPromise) return this.reloadPromise;

    this.reloadPromise = (async (): Promise<void> => {
      const dbLogger = createContextLogger({ component: 'database', module: 'pool' });
      try {
        dbLogger.database('Reloading DuckDB instance (re-attaching catalogs)', {
          catalogs: this.catalogs.map((c) => c.alias),
        });

        // 1. Construction de la nouvelle instance AVANT toute mutation d'état
        const newInstance = await this.buildInstance();

        // 2. Bascule atomique : les nouvelles acquisitions utilisent le catalogue à jour
        const oldInstance = this.instance;
        const oldConnections = this.pool;
        this.instance = newInstance;
        this.instancePromise = Promise.resolve(newInstance);
        this.pool = [];

        // 3. Drainage et fermeture de l'ancienne instance en arrière-plan ; la
        // promesse est conservée pour awaitDrain() (montée de version du cache)
        this.lastDrain = this.drainAndClose(oldInstance, oldConnections);

        // Pool neuf et vide : les acquisitions en file sont servies sur la nouvelle instance
        this.dispatch();

        dbLogger.database('DuckDB instance reloaded successfully', {
          drainingConnections: oldConnections.length,
        });
      } finally {
        // Libération de la garde, succès comme échec
        this.reloadPromise = null;
      }
    })();

    return this.reloadPromise;
  }

  /**
   * Wait until the instance retired by the last {@link reload} is drained and closed.
   *
   * After it resolves, no connection of the retired instance is still running a
   * query, so every connection in use reads the current catalog state. The
   * database manager awaits it before switching the cache keys to the new data
   * version: old data can then never be written under a new-version key.
   * Resolves immediately when no reload has happened.
   */
  async awaitDrain(): Promise<void> {
    await this.lastDrain;
  }

  /**
   * Discover the list of schemas actually exposed by each attached catalog.
   *
   * Runs a single query on the live shared instance ({@link listCatalogSchemas}),
   * filtering out the engine's internal schemas; nested schemas come back by
   * their full path. The result is the
   * authoritative inventory of what DuckLake reports; the `DatabaseManager`
   * then reconciles it with the configured allow-list (intersection + warn for
   * configured-but-missing schemas).
   *
   * @returns Map from catalog alias to the list of schemas discovered for it.
   *   Catalogs with no discovered schemas are returned as an empty array (the
   *   caller decides the fallback policy).
   */
  async discoverCatalogSchemas(): Promise<Record<string, string[]>> {
    const instance = await this.initializeInstance();
    const conn = await instance.connect();
    try {
      return await listCatalogSchemas(
        conn,
        this.catalogs.map((c) => c.alias),
      );
    } finally {
      conn.closeSync();
    }
  }

  /**
   * Reattach a single catalog on the live shared instance (scoped DETACH + ATTACH).
   *
   * Unlike {@link reload}, this does not rebuild the whole instance: it runs a
   * `DETACH` followed by the catalog's ATTACH statements on the current instance,
   * so one catalog can be refreshed without touching the others. Calls are
   * serialized per alias via `reloadOnePromises` to dedupe concurrent
   * reattachments of the same catalog.
   *
   * Caveat (shared single instance): a query already running against this catalog
   * during the brief DETACH/ATTACH window may error. This is an admin-triggered,
   * low-frequency operation, so the tradeoff is accepted.
   *
   * @param catalogId - Alias of the catalog to reattach.
   * @throws {Error} If the catalog is not attached, or the reattach fails.
   */
  async reloadOne(catalogId: string): Promise<void> {
    // Déduplication des reattach concurrents du même catalogue
    const inFlight = this.reloadOnePromises.get(catalogId);
    if (inFlight) return inFlight;

    // Recherche de l'entrée de catalogue par alias
    const catalog = this.catalogs.find((c) => c.alias === catalogId);
    if (!catalog) {
      throw new Error(`Catalog '${catalogId}' is not attached to the pool.`);
    }

    const promise = (async (): Promise<void> => {
      const dbLogger = createContextLogger({ component: 'database', module: 'pool' });
      try {
        dbLogger.database('Reattaching single catalog', { catalog: catalogId });

        // Instance partagée vivante (initialisée paresseusement si nécessaire)
        const instance = await this.initializeInstance();
        const conn = await instance.connect();
        try {
          // DETACH du catalogue. Enveloppé dans un try/catch : si le catalogue
          // n'était pas attaché, on poursuit vers le ré-ATTACH ; s'il est occupé,
          // le ré-ATTACH échouera et l'erreur remontera à l'appelant (admin).
          try {
            await conn.run(`DETACH ${quoteIdent(catalogId)}`);
          } catch (detachError) {
            dbLogger.warn('DETACH skipped during single-catalog reload (continuing)', {
              catalog: catalogId,
              error: (detachError as Error).message,
            });
          }

          // Ré-ATTACH avec l'état le plus récent (secret Postgres recréé si besoin)
          for (const statement of buildCatalogSql(catalog)) {
            await conn.run(statement);
          }
        } finally {
          conn.closeSync();
        }

        dbLogger.database('Single catalog reattached successfully', { catalog: catalogId });
      } finally {
        // Libération du verrou pour ce catalogue, succès comme échec
        this.reloadOnePromises.delete(catalogId);
      }
    })();

    this.reloadOnePromises.set(catalogId, promise);
    return promise;
  }

  /**
   * Wait for in-flight requests on a retired instance to finish, then close it.
   * Connections still in use are tracked in {@link draining} so that release()
   * can flag them done; after the drain window elapses they are force-closed.
   *
   * @param oldInstance - The retired DuckDB instance to close.
   * @param oldConnections - Connections bound to the retired instance.
   */
  private async drainAndClose(
    oldInstance: DuckDBInstance | null,
    oldConnections: ConnectionWrapper[],
  ): Promise<void> {
    const dbLogger = createContextLogger({ component: 'database', module: 'pool' });

    // Suivi des connexions en drainage pour que release() puisse les marquer libres
    this.draining.push(...oldConnections);

    // Attente que les requêtes en vol se terminent, plafonnée par drainTimeout
    const deadline = Date.now() + this.drainTimeout;
    while (oldConnections.some((c) => c.inUse) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, this.retryDelay));
    }

    const stillBusy = oldConnections.filter((c) => c.inUse).length;
    if (stillBusy > 0) {
      dbLogger.warn('Force-closing in-flight connections after drain timeout', {
        stillBusy,
        drainTimeout: this.drainTimeout,
      });
    }

    // Fermeture des anciennes connexions puis de l'ancienne instance
    const results = await Promise.allSettled(oldConnections.map((c) => c.close()));
    results.forEach((result, i) => {
      if (result.status === 'rejected') {
        dbLogger.error(`Failed to close drained connection #${i}`, result.reason);
      }
    });

    if (oldInstance) {
      try {
        oldInstance.closeSync();
      } catch (error) {
        dbLogger.error('Failed to close retired DuckDB instance', error);
      }
    }

    // Retrait des connexions drainées du suivi
    this.draining = this.draining.filter((c) => !oldConnections.includes(c));
  }

  /**
   * Open a new connection on the live shared instance and wrap it.
   *
   * The caller must have reserved the slot beforehand (see {@link creating}).
   * If a reload swapped the instance while the connection was being opened,
   * that connection belongs to the retired instance: it is closed and the
   * opening starts again on the new one, so a retired connection never enters
   * the live pool.
   *
   * @returns A connection wrapper with query methods, marked in use.
   */
  private async openConnection(): Promise<ConnectionWrapper> {
    let instance: DuckDBInstance;
    let duckdbConnection: DuckDBConnection;
    for (;;) {
      // Initialisation paresseuse de l'instance partagée (idempotente)
      instance = await this.initializeInstance();
      // Nouvelle connexion à l'instance partagée
      duckdbConnection = await instance.connect();
      if (this.instance === instance) break;
      // Instance remplacée pendant l'ouverture : connexion retirée, nouvel essai
      duckdbConnection.closeSync();
    }

    // Création d'un wrapper exposant les méthodes de requête
    return {
      instance,
      conn: duckdbConnection,
      inUse: true,

      /**
       * Execute a query and return results as objects.
       * Values are serialized by the single DuckDB → JSON converter.
       *
       * @param query - SQL query to execute.
       * @param params - Parameters for prepared statement.
       * @returns Query results as array of row objects.
       */
      all: async (query: string, params: unknown[] = []): Promise<Record<string, Json>[]> => {
        const result = await runQuery(duckdbConnection, query, params);
        return result.convertRowObjects(jsonValueConverter);
      },

      /**
       * Execute a query and return results as a JSON array.
       * Optimized for D3 visualization (array of arrays).
       *
       * @param query - SQL query to execute.
       * @param params - Parameters for prepared statement.
       * @returns Query results as JSON array of arrays.
       */
      getAsJsonArray: async (query: string, params: unknown[] = []): Promise<Json[][]> => {
        const result = await runQuery(duckdbConnection, query, params);
        return result.convertRows(jsonValueConverter);
      },

      /**
       * Execute a query and return D3-friendly result with column metadata.
       *
       * @param query - SQL query to execute.
       * @param params - Parameters for prepared statement.
       * @returns Data with columns, rows, count, and numeric/temporal extents.
       */
      getWithMetadata: async (
        query: string,
        params: unknown[] = [],
      ): Promise<WithMetadataResult> => {
        const result = await runQuery(duckdbConnection, query, params);
        const columnNames = result.columnNames();
        const columnTypes = result.columnTypes();
        const rows = await result.convertRowObjects(jsonValueConverter);

        return {
          columns: columnNames,
          columnTypes: columnTypes.map((type) => type.toString()),
          data: rows,
          metadata: {
            count: rows.length,
            extents: computeExtents(columnNames, columnTypes, rows),
          },
        };
      },

      /**
       * Execute a SQL statement without returning results (DDL, utilities).
       *
       * @param query - SQL statement to execute.
       */
      exec: async (query: string): Promise<void> => {
        await duckdbConnection.run(query);
      },

      /**
       * Close this specific connection.
       */
      close: async (): Promise<void> => {
        duckdbConnection.closeSync();
      },
    };
  }

  /**
   * Whether a new connection may be opened without exceeding maxConnections.
   * Counts the connections being opened, whose slot is already reserved.
   */
  private hasCapacity(): boolean {
    return this.pool.length + this.creating < this.maxConnections;
  }

  /**
   * Open a connection in a slot reserved synchronously by the caller.
   *
   * The slot is released on failure and handed to the next queued acquisition
   * (via {@link dispatch}), so a failed opening never shrinks the pool.
   *
   * @returns The new connection, already in the pool and marked in use.
   */
  private async openInReservedSlot(): Promise<ConnectionWrapper> {
    try {
      const connection = await this.openConnection();
      this.pool.push(connection);
      return connection;
    } finally {
      this.creating--;
      // Créneau libre (échec) ou file non vide : service de la tête de file
      this.dispatch();
    }
  }

  /**
   * Record one served acquisition in the metrics.
   *
   * @param waitedMs - Time spent waiting for the connection.
   */
  private recordAcquisition(waitedMs: number): void {
    this.acquireCounters.total++;
    this.waitSamples.push(waitedMs);
    if (this.waitSamples.length > MAX_WAIT_SAMPLES) this.waitSamples.shift();
  }

  /**
   * Serve queued acquisitions while the pool has spare capacity.
   *
   * Called when capacity may have appeared without a release: after a failed
   * opening (slot given back) and after a reload (fresh, empty pool). Each
   * head waiter gets a slot reserved synchronously, then its own connection.
   */
  private dispatch(): void {
    while (this.waiters.length > 0 && this.hasCapacity()) {
      const waiter = this.waiters.shift()!;
      waiter.cleanup();
      this.creating++;
      this.openInReservedSlot().then(
        (connection) => {
          this.recordAcquisition(Date.now() - waiter.enqueuedAt);
          waiter.resolve(connection);
        },
        (error) => waiter.reject(error),
      );
    }
  }

  /**
   * Acquire a connection from the pool or create a new one.
   *
   * - An idle connection is reused at once, unless acquisitions are already
   *   queued (they come first).
   * - Otherwise, a new connection is opened if the pool is below capacity:
   *   the slot is reserved synchronously, before any await, so concurrent
   *   callers can never open more than maxConnections connections.
   * - Otherwise the call joins a FIFO queue; {@link release} hands the freed
   *   connection directly to the head of the queue. No polling.
   *
   * @param signal - Optional cancellation signal: an abort removes the call
   *   from the queue and rejects it with the abort reason.
   * @returns A connection wrapper with query methods, marked in use.
   * @throws {Error} If the queued acquisition times out, or the signal aborts.
   */
  async acquire(signal?: AbortSignal): Promise<ConnectionWrapper> {
    signal?.throwIfAborted();

    // Personne en file : connexion libre réutilisée, ou créneau réservé
    // synchronement (avant tout await) puis ouverture d'une connexion
    if (this.waiters.length === 0) {
      const idle = this.pool.find((conn) => !conn.inUse);
      if (idle) {
        idle.inUse = true;
        this.recordAcquisition(0);
        return idle;
      }
      if (this.hasCapacity()) {
        this.creating++;
        const connection = await this.openInReservedSlot();
        this.recordAcquisition(0);
        return connection;
      }
    }

    // Pool saturé : attente en file FIFO jusqu'à la remise d'une connexion
    this.acquireCounters.queued++;
    createContextLogger({ component: 'database' }).database('Waiting for a pool connection', {
      poolSize: this.pool.length,
      waiting: this.waiters.length + 1,
    });
    return new Promise<ConnectionWrapper>((resolve, reject) => {
      // Retrait de la file (timeout ou abandon) : la connexion n'est jamais remise.
      // Appelé de façon asynchrone uniquement, une fois `waiter` défini.
      const leaveQueue = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        waiter.cleanup();
      };
      const onAbort = (): void => {
        leaveQueue();
        this.acquireCounters.aborted++;
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        leaveQueue();
        this.acquireCounters.timeouts++;
        reject(new Error(`Connection acquisition timeout after ${this.acquireTimeout}ms`));
      }, this.acquireTimeout);
      const waiter: Waiter = {
        resolve,
        reject,
        enqueuedAt: Date.now(),
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
      // Capacité apparue entre-temps (ouverture échouée) : service immédiat
      this.dispatch();
    });
  }

  /**
   * Release a connection back to the pool.
   *
   * When acquisitions are queued, the connection is handed directly to the
   * head of the queue (it stays in use); otherwise it is marked available.
   *
   * @param connection - The connection wrapper to release.
   */
  release(connection: ConnectionWrapper): void {
    const connIndex = this.pool.findIndex((conn) => conn.conn === connection.conn);
    if (connIndex >= 0) {
      const waiter = this.waiters.shift();
      if (waiter) {
        // Remise directe à la tête de file : aucune acquisition ne peut doubler
        waiter.cleanup();
        this.recordAcquisition(Date.now() - waiter.enqueuedAt);
        waiter.resolve(this.pool[connIndex]);
        return;
      }
      // Marquage comme disponible pour la prochaine acquisition
      this.pool[connIndex].inUse = false;
      return;
    }
    // Connexion appartenant à une instance retirée (reload en cours) : on la marque
    // libre pour que le drainage puisse la fermer dès la fin de la requête en vol.
    const drainIndex = this.draining.findIndex((conn) => conn.conn === connection.conn);
    if (drainIndex >= 0) {
      this.draining[drainIndex].inUse = false;
    }
  }

  /**
   * Snapshot of the pool occupation, queue and acquisition wait times.
   *
   * @returns Statistics exposed by /ready and /metrics.
   */
  getStats(): PoolStats {
    const samples = this.waitSamples;
    const sorted = [...samples].sort((a, b) => a - b);
    const using = this.pool.filter((c) => c.inUse).length;
    return {
      available: this.pool.length - using,
      using,
      total: this.pool.length,
      creating: this.creating,
      waiting: this.waiters.length,
      maxConnections: this.maxConnections,
      attachedCatalogs: this.catalogs.map((c) => c.alias),
      acquire: {
        ...this.acquireCounters,
        waitMs: {
          avg:
            samples.length > 0
              ? Math.round(samples.reduce((a, b) => a + b, 0) / samples.length)
              : 0,
          p95: sorted.length > 0 ? sorted[Math.floor(sorted.length * 0.95)] : 0,
          max: sorted.length > 0 ? sorted[sorted.length - 1] : 0,
          samples: samples.length,
        },
      },
    };
  }

  /**
   * Close all connections and the shared DuckDB instance.
   */
  async close(): Promise<void> {
    const dbLogger = createContextLogger({ component: 'database' });

    // Acquisitions en file rejetées : aucune connexion ne leur sera remise
    for (const waiter of this.waiters.splice(0)) {
      waiter.cleanup();
      waiter.reject(new Error('Connection pool closed'));
    }

    // allSettled pour fermer toutes les connexions même si l'une échoue,
    // y compris celles encore en cours de drainage après un reload
    const allConnections = [...this.pool, ...this.draining];
    const results = await Promise.allSettled(allConnections.map((conn) => conn.close()));
    results.forEach((result, i) => {
      if (result.status === 'rejected') {
        dbLogger.error(`Failed to close pool connection #${i}`, result.reason);
      }
    });

    // Fermeture de l'instance DuckDB partagée
    if (this.instance) {
      try {
        this.instance.closeSync();
      } catch (error) {
        dbLogger.error('Failed to close DuckDB instance', error);
      }
    }

    // Réinitialisation complète du pool
    this.pool = [];
    this.draining = [];
    this.instance = null;
    this.instancePromise = null;
  }
}

export { DuckDBPool };
