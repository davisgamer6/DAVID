import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Usamos el modulo `node:sqlite`, integrado en Node.js desde la version 22.5
 * (a diferencia de `better-sqlite3`, no requiere compilar codigo nativo con
 * Python/Visual Studio, lo cual es una fuente comun de errores de
 * instalacion en Windows para usuarios sin experiencia tecnica).
 */
export type Db = DatabaseSync;

let dbInstance: DatabaseSync | null = null;

export function getDb(dbPath: string): DatabaseSync {
  if (dbInstance) return dbInstance;

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
  db.exec("PRAGMA journal_mode = WAL;");

  const migrationsSql = fs.readFileSync(path.join(__dirname, "migrations.sql"), "utf-8");
  db.exec(migrationsSql);
  migrateExistingColumns(db);

  dbInstance = db;
  return db;
}

/**
 * `CREATE TABLE IF NOT EXISTS` no actualiza tablas que ya existian de una
 * version anterior del bot (cuando el bucle de aprendizaje usaba Claude en
 * vez de Jev). Esto adapta bases de datos viejas sin borrar el historial.
 */
function migrateExistingColumns(db: DatabaseSync): void {
  const columns = (db.prepare(`PRAGMA table_info(strategy_adjustments)`).all() as { name: string }[]).map(
    (c) => c.name
  );
  const has = (name: string) => columns.includes(name);

  if (has("claude_summary") && !has("model_summary")) {
    db.exec(`ALTER TABLE strategy_adjustments RENAME COLUMN claude_summary TO model_summary`);
  }
  if (!has("model_provider")) {
    db.exec(`ALTER TABLE strategy_adjustments ADD COLUMN model_provider TEXT NOT NULL DEFAULT 'jev'`);
  }
  if (!has("raw_answers_json")) {
    db.exec(`ALTER TABLE strategy_adjustments ADD COLUMN raw_answers_json TEXT`);
  }
}
