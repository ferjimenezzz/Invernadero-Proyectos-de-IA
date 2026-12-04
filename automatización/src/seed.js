// Ejecuta sql/01_carga_agronomica.sql sobre PostgreSQL local e imprime el estado resultante.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cargarConfig, redactarUrl } from './config.js';
import { consultarCatalogos, crearPool } from './db.js';

const RAIZ = fileURLToPath(new URL('..', import.meta.url));
const SQL_PATH = resolve(RAIZ, 'sql', '01_carga_agronomica.sql');

async function main() {
  const cfg = cargarConfig();
  const sql = readFileSync(SQL_PATH, 'utf8');
  console.log(`Aplicando carga agronómica en ${redactarUrl(cfg.databaseUrl)}...`);

  const pool = crearPool(cfg.databaseUrl);
  try {
    await pool.query(sql);
    const res = await consultarCatalogos(pool, cfg.nodoCodigo);
    console.log('Carga agronómica aplicada.');
    console.log('Nodo:', res.nodo);
    console.log('Actuadores:', res.actuadores);
    console.log('Umbrales:');
    console.table(res.umbrales);
    console.log('Reglas:');
    console.table(res.reglas);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(`ERROR en seed:agronomia: ${err.message}`);
  process.exitCode = 1;
});
