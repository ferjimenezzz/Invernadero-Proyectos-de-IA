import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cargarConfig, redactarUrl, resolverDatabaseUrl } from '../src/config.js';

describe('configuración local de automatización', () => {
  it('usa DATABASE_URL directamente cuando está definida', () => {
    const url = resolverDatabaseUrl({
      env: { DATABASE_URL: 'postgresql://user:secreto@localhost:5432/mi_bd' },
    });
    assert.equal(url, 'postgresql://user:secreto@localhost:5432/mi_bd');
  });

  it('reutiliza LOCAL_DB_URL de backend/.env cambiando a DB_NAME', () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-cfg-'));
    try {
      const envPath = join(dir, '.env');
      writeFileSync(envPath, 'LOCAL_DB_URL=postgresql://postgres:clave123@localhost:5432/postgres\n');
      const url = resolverDatabaseUrl({
        env: { DB_NAME: 'invernadero_test' },
        backendEnvPath: envPath,
      });
      assert.equal(url, 'postgresql://postgres:clave123@localhost:5432/invernadero_test');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redacta la contraseña de la URL para logs', () => {
    assert.equal(
      redactarUrl('postgresql://postgres:supersecreto@localhost:5432/invernadero_test'),
      'postgresql://postgres:***@localhost:5432/invernadero_test',
    );
  });

  it('aplica valores por defecto seguros en cargarConfig', () => {
    const cfg = cargarConfig({
      skipDotEnv: true,
      env: { DATABASE_URL: 'postgresql://postgres:x@localhost:5432/invernadero_test' },
    });
    assert.equal(cfg.nodoCodigo, 'invernadero_albahaca_01');
    assert.equal(cfg.evalIntervalMs, 3000);
    assert.equal(cfg.cmdTimeoutMs, 15000);
    assert.equal(cfg.mqtt.url, 'mqtt://localhost:1883');
    assert.equal(cfg.mqtt.topics.comandos, 'invernadero/albahaca/invernadero_albahaca_01/comandos');
  });
});
