import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** Copies de la base que Disbox écrit dans `<données>/tmp`, le temps d'une sauvegarde ou d'une restauration. */
const TEMPORARY_COPY = /^(?:instantane|restauration)-[\w-]+\.db(?:-journal|-wal|-shm)?$/;

/** Au démarrage du serveur, efface celles qu'un arrêt brutal a laissées ; renvoie leur nombre. */
export function removeTemporaryCopies(dataDir: string): number {
  const directory = join(dataDir, 'tmp');
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => TEMPORARY_COPY.test(name));
  } catch {
    return 0;
  }
  for (const name of names) {
    rmSync(join(directory, name), { force: true });
  }
  return names.length;
}
