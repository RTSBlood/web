import type { DatabaseSync } from 'node:sqlite';

/**
 * Annule la transaction en cours. SQLite l'a parfois déjà annulée lui-même (disque plein) : un second `ROLLBACK`
 * échouerait à son tour et masquerait la cause.
 */
export function rollback(db: DatabaseSync): void {
  if (db.isTransaction) {
    db.exec('ROLLBACK');
  }
}

/** Revient à un point de sauvegarde et le referme, avec la même précaution. */
export function rollbackTo(db: DatabaseSync, savepoint: string): void {
  if (db.isTransaction) {
    db.exec(`ROLLBACK TO ${savepoint}`);
    db.exec(`RELEASE ${savepoint}`);
  }
}
