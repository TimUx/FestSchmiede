import { spawn } from 'child_process';
import { createReadStream, createWriteStream, existsSync } from 'fs';
import { rm } from 'fs/promises';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { createGunzip, createGzip } from 'zlib';
import type { DbConnectionConfig } from './dbConnection';

function pgEnv(db: DbConnectionConfig): NodeJS.ProcessEnv {
  return { ...process.env, PGPASSWORD: db.password };
}

function waitForClose(child: ReturnType<typeof spawn>, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} fehlgeschlagen (Exit ${code ?? 'unknown'})`));
    });
  });
}

export async function assertPgToolsAvailable(): Promise<void> {
  for (const cmd of ['pg_dump', 'psql', 'gzip', 'gunzip']) {
    await assertCommandAvailable(cmd);
  }
}

async function assertCommandAvailable(cmd: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('sh', ['-c', `command -v ${cmd} >/dev/null 2>&1`]);
    child.on('error', () => reject(new Error(`Befehl '${cmd}' nicht verfügbar`)));
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Befehl '${cmd}' nicht verfügbar`))));
  });
}

function connectionArgs(db: DbConnectionConfig): string[] {
  return ['-h', db.host, '-p', String(db.port), '-U', db.user, '-d', db.database];
}

async function getServerMajorVersion(db: DbConnectionConfig): Promise<number> {
  const psql = spawn('psql', [...connectionArgs(db), '-v', 'ON_ERROR_STOP=1', '-tAc', 'SHOW server_version_num'], {
    env: pgEnv(db),
  });
  const chunks: Buffer[] = [];
  psql.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  psql.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk));
  await waitForClose(psql, 'psql');
  const versionNumber = Number(Buffer.concat(chunks).toString('utf8').trim());
  if (!Number.isInteger(versionNumber) || versionNumber <= 0) {
    throw new Error('PostgreSQL-Serverversion konnte nicht ermittelt werden');
  }
  return Math.floor(versionNumber / 10000);
}

/**
 * Wählt pg_dump passend zur Serverversion: Dumps einer neueren Hauptversion lassen sich
 * nicht zuverlässig in einen älteren Server zurückspielen, ältere Clients lehnen neuere Server ab.
 */
export function selectPgDump(serverMajor: number, exists: (file: string) => boolean = existsSync): string {
  for (let major = serverMajor; major <= serverMajor + 10; major += 1) {
    const candidate = `/usr/libexec/postgresql${major}/pg_dump`;
    if (exists(candidate)) return candidate;
  }
  return 'pg_dump';
}

export async function createPgDumpGzip(outputPath: string, db: DbConnectionConfig): Promise<void> {
  const pgDump = spawn(
    selectPgDump(await getServerMajorVersion(db)),
    [...connectionArgs(db), '--no-owner', '--no-acl', '--clean', '--if-exists'],
    { env: pgEnv(db) }
  );
  pgDump.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk));

  const results = await Promise.allSettled([
    waitForClose(pgDump, 'pg_dump'),
    pipeline(pgDump.stdout, createGzip(), createWriteStream(outputPath)),
  ]);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) {
    // Unvollständige Dateien dürfen nicht als wiederherstellbares Backup erscheinen.
    await rm(outputPath, { force: true });
    throw failed.reason;
  }
}

const DUMP_COMPLETE_MARKER = '-- PostgreSQL database dump complete';
const FIRST_DUMP_OBJECT = /^(?:CREATE|ALTER|DROP|COPY|INSERT) /m;
const TRANSACTION_TIMEOUT = /^SET transaction_timeout = 0;\r?\n/m;

/**
 * Entfernt alle Objekte der Anwendung, auch solche, die das Backup nicht kennt (z. B. aus
 * späteren Migrationen) – sonst scheitern ältere Backups an Abhängigkeiten.
 * Objekte fremder Rollen und von Erweiterungen bleiben unberührt.
 */
const CLEAR_PUBLIC_SCHEMA = `
DO $festschmiede$
DECLARE item record;
BEGIN
  FOR item IN
    SELECT format('DROP %s IF EXISTS public.%I CASCADE',
             CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END,
             c.relname) AS command
      FROM pg_catalog.pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
       AND pg_catalog.pg_has_role(c.relowner, 'USAGE')
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                        WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
     ORDER BY c.relkind = 'S'
  LOOP
    EXECUTE item.command;
  END LOOP;
  FOR item IN
    SELECT format('DROP TYPE IF EXISTS public.%I CASCADE', t.typname) AS command
      FROM pg_catalog.pg_type t
     WHERE t.typnamespace = 'public'::regnamespace AND t.typtype IN ('e', 'd')
       AND pg_catalog.pg_has_role(t.typowner, 'USAGE')
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                        WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
  LOOP
    EXECUTE item.command;
  END LOOP;
END
$festschmiede$;
`;

/**
 * Liefert den Dump als eine Transaktion. COMMIT folgt nur nach vollständig gelesenem Dump;
 * bricht das Lesen ab, verwirft der Server alle Änderungen.
 */
export async function* buildRestoreSql(
  dump: AsyncIterable<Buffer>,
  serverMajor: number
): AsyncGenerator<Buffer> {
  yield Buffer.from(`BEGIN;\nSET LOCAL client_min_messages = warning;${CLEAR_PUBLIC_SCHEMA}`);

  let header: Buffer | null = Buffer.alloc(0);
  let tail = '';
  const stripHeader = (buffer: Buffer): Buffer => {
    // latin1 bildet jedes Byte eindeutig ab, der Inhalt bleibt unverändert.
    const text = buffer.toString('latin1');
    const end = text.search(FIRST_DUMP_OBJECT);
    const headerEnd = end === -1 ? text.length : end;
    return Buffer.from(text.slice(0, headerEnd).replace(TRANSACTION_TIMEOUT, '') + text.slice(headerEnd), 'latin1');
  };

  for await (const chunk of dump) {
    tail = (tail + chunk.toString('latin1')).slice(-1024);
    if (header === null) {
      yield chunk;
      continue;
    }
    header = Buffer.concat([header, chunk]);
    if (FIRST_DUMP_OBJECT.test(header.toString('latin1'))) {
      // transaction_timeout gibt es erst ab PostgreSQL 17. Nur der Kopf wird angepasst, nie Daten.
      yield serverMajor < 17 ? stripHeader(header) : header;
      header = null;
    }
  }
  if (header !== null) yield serverMajor < 17 ? stripHeader(header) : header;

  if (!tail.includes(DUMP_COMPLETE_MARKER)) {
    throw new Error('Backup ist unvollständig (Endmarkierung von pg_dump fehlt)');
  }
  yield Buffer.from('\nCOMMIT;\n');
}

export async function restorePgDumpGzip(inputPath: string, db: DbConnectionConfig): Promise<void> {
  const serverMajor = await getServerMajorVersion(db);
  await terminateOtherDatabaseSessions(db);

  const psql = spawn('psql', [...connectionArgs(db), '-X', '-q', '-v', 'ON_ERROR_STOP=1'], {
    env: pgEnv(db),
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let stderr = '';
  psql.stderr.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk);
    if (stderr.length < 8192) stderr += chunk.toString('utf8');
  });

  let readError: unknown;
  const source = async function* (): AsyncGenerator<Buffer> {
    try {
      const gunzip = createGunzip();
      createReadStream(inputPath).on('error', (err) => gunzip.destroy(err)).pipe(gunzip);
      yield* buildRestoreSql(gunzip, serverMajor);
    } catch (err) {
      readError = err;
      throw err;
    }
  };
  const [exit, feed] = await Promise.allSettled([
    waitForClose(psql, 'psql'),
    pipeline(Readable.from(source()), psql.stdin),
  ]);

  // Ein Lesefehler ist die Ursache; bricht psql ab, ist der Schreibfehler (EPIPE) nur die Folge.
  if (readError) throw readError;
  if (exit.status === 'rejected') {
    const detail = /^(?:psql:[^\n]*?)?(?:ERROR|FATAL):\s*([^\n]+)/m.exec(stderr)?.[1];
    throw new Error(detail ? `PostgreSQL meldet: ${detail}` : String((exit.reason as Error).message));
  }
  if (feed.status === 'rejected') throw feed.reason;
}

async function terminateOtherDatabaseSessions(db: DbConnectionConfig): Promise<void> {
  const psql = spawn(
    'psql',
    [
      ...connectionArgs(db),
      '-v', 'ON_ERROR_STOP=1',
      '-c',
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid();",
    ],
    { env: pgEnv(db), stdio: ['ignore', 'ignore', 'pipe'] }
  );
  psql.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
  await waitForClose(psql, 'psql');
}

export async function validateGzipFile(filePath: string): Promise<{ sizeBytes: number }> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('gzip', ['-t', filePath]);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('Ungültiges gzip-Archiv'))));
  });
  const { statSync } = await import('fs');
  const sizeBytes = statSync(filePath).size;
  if (sizeBytes < 100) {
    throw new Error(`Backup-Datei ist zu klein (${sizeBytes} Bytes)`);
  }
  return { sizeBytes };
}

export async function readGzipJson<T>(filePath: string): Promise<T> {
  const gunzip = spawn('gunzip', ['-c', filePath]);
  const chunks: Buffer[] = [];
  gunzip.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  await waitForClose(gunzip, 'gunzip');
  const raw = Buffer.concat(chunks).toString('utf8');
  return JSON.parse(raw) as T;
}

export async function writeGzipJson(outputPath: string, payload: unknown): Promise<void> {
  const gzip = spawn('gzip', ['-c']);
  const out = createWriteStream(outputPath);
  gzip.stdin.write(JSON.stringify(payload, jsonReplacer, 2));
  gzip.stdin.end();
  gzip.stdout.pipe(out);
  await Promise.all([pipeline(gzip.stdout, out), waitForClose(gzip, 'gzip')]);
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (value !== null && typeof value === 'object' && 'toFixed' in value && typeof (value as { toFixed: unknown }).toFixed === 'function') {
    return value.toString();
  }
  return value;
}

export async function readGzipTextSample(filePath: string, maxBytes = 4096): Promise<string> {
  const input = createReadStream(filePath);
  const gunzip = spawn('gunzip', ['-c']);
  input.pipe(gunzip.stdin);
  const chunks: Buffer[] = [];
  let total = 0;
  gunzip.stdout.on('data', (chunk: Buffer) => {
    if (total >= maxBytes) return;
    chunks.push(chunk.subarray(0, maxBytes - total));
    total += chunk.length;
  });
  await waitForClose(gunzip, 'gunzip');
  return Buffer.concat(chunks).toString('utf8');
}
