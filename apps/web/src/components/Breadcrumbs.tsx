import type { FileEntry } from '@disbox/shared';
import { displayName } from '../lib/format.ts';
import { folderHref, isPlainClick } from '../lib/navigation.ts';

interface BreadcrumbsProps {
  readonly trail: readonly FileEntry[];
  readonly current: FileEntry | null;
  readonly onNavigate: (folderId: number | null) => void;
}

/** Fil d'Ariane : liste ordonnée de liens, séparateurs générés en CSS, page courante marquée. */
export function Breadcrumbs({ trail, current, onNavigate }: BreadcrumbsProps) {
  const link = (folderId: number | null, label: string, isCurrent: boolean) => (
    <a
      href={folderHref(folderId)}
      aria-current={isCurrent ? 'page' : undefined}
      onClick={(event) => {
        if (isPlainClick(event)) {
          event.preventDefault();
          onNavigate(folderId);
        }
      }}
    >
      <bdi>{displayName(label)}</bdi>
    </a>
  );
  return (
    <nav aria-label="Fil d’Ariane" className="breadcrumbs">
      <ol>
        <li>{link(null, 'Mes fichiers', current === null)}</li>
        {trail.map((entry) => (
          <li key={entry.id}>{link(entry.id, entry.name, false)}</li>
        ))}
        {current && <li>{link(current.id, current.name, true)}</li>}
      </ol>
    </nav>
  );
}
