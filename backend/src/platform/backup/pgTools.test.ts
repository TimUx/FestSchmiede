import { spawn } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertPgToolsAvailable, buildRestoreSql, selectPgDump } from './pgTools';

vi.mock('child_process', () => ({
  spawn: vi.fn(),
}));

describe('assertPgToolsAvailable', () => {
  afterEach(() => {
    vi.mocked(spawn).mockReset();
  });

  it('prüft Verfügbarkeit per command -v statt --version', async () => {
    vi.mocked(spawn).mockImplementation((_cmd, args) => {
      const shellCmd = String(args?.[1] ?? '');
      const child = {
        on: (event: string, handler: (code?: number) => void) => {
          if (event === 'close') {
            handler(shellCmd.includes('pg_dump') ? 1 : 0);
          }
          return child;
        },
      };
      return child as never;
    });

    await expect(assertPgToolsAvailable()).rejects.toThrow("Befehl 'pg_dump' nicht verfügbar");

    expect(spawn).toHaveBeenCalledWith('sh', ['-c', 'command -v pg_dump >/dev/null 2>&1']);
    expect(spawn).not.toHaveBeenCalledWith('pg_dump', ['--version']);
    expect(spawn).not.toHaveBeenCalledWith('gunzip', ['--version']);
  });
});

describe('selectPgDump', () => {
  const installed = (...majors: number[]) => (file: string) =>
    majors.some((major) => file === `/usr/libexec/postgresql${major}/pg_dump`);

  it('nimmt die Hauptversion des Servers, sonst die nächsthöhere', () => {
    expect(selectPgDump(16, installed(16, 17, 18))).toBe('/usr/libexec/postgresql16/pg_dump');
    expect(selectPgDump(18, installed(16, 17, 18))).toBe('/usr/libexec/postgresql18/pg_dump');
    expect(selectPgDump(15, installed(16, 17, 18))).toBe('/usr/libexec/postgresql16/pg_dump');
  });

  it('fällt ohne passende Version auf pg_dump aus dem PATH zurück', () => {
    expect(selectPgDump(19, installed(16, 17, 18))).toBe('pg_dump');
  });
});

describe('buildRestoreSql', () => {
  const header = '-- PostgreSQL database dump\n\nSET lock_timeout = 0;\nSET transaction_timeout = 0;\nSET row_security = off;\n\n';
  const body = 'CREATE TABLE public.t (n text);\nCOPY public.t (n) FROM stdin;\nSET transaction_timeout = 0;\nÄpfel\n\\.\n';
  const footer = '--\n-- PostgreSQL database dump complete\n--\n';

  async function run(sql: string, serverMajor: number, chunkSize = 7): Promise<string> {
    const bytes = Buffer.from(sql, 'utf8');
    async function* chunks() {
      for (let i = 0; i < bytes.length; i += chunkSize) yield bytes.subarray(i, i + chunkSize);
    }
    const out: Buffer[] = [];
    for await (const chunk of buildRestoreSql(chunks(), serverMajor)) out.push(chunk);
    return Buffer.concat(out).toString('utf8');
  }

  it('entfernt transaction_timeout vor PostgreSQL 17 nur aus dem Kopf, nie aus Daten', async () => {
    const sql = await run(header + body + footer, 16);
    expect(sql).toContain(header.replace('SET transaction_timeout = 0;\n', '') + body + footer);
    expect(sql.startsWith('BEGIN;')).toBe(true);
    expect(sql.endsWith('\nCOMMIT;\n')).toBe(true);
  });

  it('lässt den Dump ab PostgreSQL 17 unverändert', async () => {
    expect(await run(header + body + footer, 17)).toContain(header + body + footer);
  });

  it('schließt einen unvollständigen Dump nicht mit COMMIT ab', async () => {
    const out: string[] = [];
    async function* chunks() {
      yield Buffer.from(header + body);
    }
    await expect(async () => {
      for await (const chunk of buildRestoreSql(chunks(), 16)) out.push(chunk.toString('utf8'));
    }).rejects.toThrow('unvollständig');
    expect(out.join('')).not.toContain('COMMIT');
  });
});
