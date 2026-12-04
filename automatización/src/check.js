// Script de diagnóstico (npm run check): valida conexión a PostgreSQL 18 local y catálogos inv.*.
import { cargarConfig, redactarUrl } from './config.js';
import { consultarCatalogos, crearPool } from './db.js';

async function main() {
  const cfg = cargarConfig();
  console.log(`Conectando a PostgreSQL local: ${redactarUrl(cfg.databaseUrl)}`);

  const pool = crearPool(cfg.databaseUrl);
  try {
    const res = await consultarCatalogos(pool, cfg.nodoCodigo);
    console.log(`OK base="${res.info.base_datos}" usuario="${res.info.usuario}"`);
    console.log('Conteos:', res.conteos);
    console.log('Nodo:', res.nodo ?? `NO ENCONTRADO (${cfg.nodoCodigo})`);
    console.log('Actuadores:', res.actuadores);
    console.log('Umbrales configurados:');
    console.table(res.umbrales);
    console.log('Reglas actuales:');
    console.table(res.reglas);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(`ERROR en check: ${err.message}`);
  process.exitCode = 1;
});
