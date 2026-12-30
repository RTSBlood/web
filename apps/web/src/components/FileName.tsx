import { splitName } from '../lib/files.ts';
import { displayName } from '../lib/format.ts';

/**
 * Nom d'un fichier ou d'un dossier. L'extension reste visible quand le nom est tronqué ; le nom complet reste le
 * nom accessible. Nom et extension sont isolés du texte voisin, quel que soit leur sens de lecture.
 */
export function FileName({ name }: { name: string }) {
  const shown = displayName(name);
  const { base, extension } = splitName(shown);
  return (
    <span className="filename" title={shown}>
      <bdi className="filename-base">{base}</bdi>
      {extension && <bdi>{extension}</bdi>}
    </span>
  );
}
