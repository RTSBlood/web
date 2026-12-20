import type { ReactNode } from 'react';

const FOLDER = 'M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2.5h8.5A1.5 1.5 0 0 1 21 10v8.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5Z';

const ICONS = {
  folder: <path d={FOLDER} />,
  file: (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
      <path d="M14 3v5h5" />
    </>
  ),
  upload: (
    <>
      <path d="M12 16V4" />
      <path d="m7 9 5-5 5 5" />
      <path d="M5 20h14" />
    </>
  ),
  download: (
    <>
      <path d="M12 4v12" />
      <path d="m7 11 5 5 5-5" />
      <path d="M5 20h14" />
    </>
  ),
  'folder-plus': (
    <>
      <path d={FOLDER} />
      <path d="M12 11v6M9 14h6" />
    </>
  ),
  'folder-upload': (
    <>
      <path d={FOLDER} />
      <path d="M12 17v-6m-2.5 2.5L12 11l2.5 2.5" />
    </>
  ),
  rename: (
    <>
      <path d="M4 20h4L19 9l-4-4L4 16Z" />
      <path d="m13.5 6.5 4 4" />
    </>
  ),
  move: (
    <>
      <path d="M4 12h11" />
      <path d="m11 7 5 5-5 5" />
      <path d="M20 5v14" />
    </>
  ),
  trash: (
    <>
      <path d="M4 7h16M10 11v6M14 11v6" />
      <path d="m6 7 1 13h10l1-13M9 7V4h6v3" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="m20 20-4.5-4.5" />
    </>
  ),
  settings: (
    <>
      <path d="M4 6h9m4 0h3M4 12h3m4 0h9M4 18h11m4 0h1" />
      <circle cx="15" cy="6" r="2" />
      <circle cx="9" cy="12" r="2" />
      <circle cx="17" cy="18" r="2" />
    </>
  ),
  logout: (
    <>
      <path d="M10 4H5v16h5" />
      <path d="m14 8 4 4-4 4M18 12H9" />
    </>
  ),
  close: <path d="M6 6l12 12M18 6 6 18" />,
  alert: (
    <>
      <path d="M12 4 2.5 20h19Z" />
      <path d="M12 10v4m0 3h.01" />
    </>
  ),
  check: <path d="m5 12 4.5 4.5L19 7" />,
  resume: (
    <>
      <path d="M20 5v5h-5" />
      <path d="M20 10a8 8 0 1 0-2.3 5.7" />
    </>
  ),
  sort: <path d="m8 9 4-4 4 4M8 15l4 4 4-4" />,
  eye: (
    <>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  'eye-off': (
    <>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
      <path d="M3 3l18 18" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  restore: (
    <>
      <path d="M4 5v5h5" />
      <path d="M4 10a8 8 0 1 1 2.3 5.7" />
    </>
  ),
  back: <path d="M19 12H5m6-6-6 6 6 6" />,
  key: (
    <>
      <circle cx="8" cy="15" r="4" />
      <path d="m10.8 12.2 8.2-8.2M16 7l2 2M14 9l2 2" />
    </>
  ),
  drive: (
    <>
      <path d="M4 15h16v4H4Z" />
      <path d="m6 15 2-9h8l2 9" />
      <path d="M16 17h.01" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;

/** Sprite inséré une seule fois ; chaque icône le référence avec `<use>`. */
export function IconSprite() {
  return (
    <svg className="icon-sprite" aria-hidden="true" focusable="false">
      {Object.entries(ICONS).map(([name, shape]) => (
        <symbol
          key={name}
          id={`icon-${name}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {shape}
        </symbol>
      ))}
    </svg>
  );
}

/** Icône décorative : le nom accessible vient toujours du bouton ou du texte voisin. */
export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg className={className ? `icon ${className}` : 'icon'} aria-hidden="true" focusable="false">
      <use href={`#icon-${name}`} />
    </svg>
  );
}

/** Logo (cube) en couleurs fixes. */
export function Logo({ size = 28 }: { size?: number }) {
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <rect width="64" height="64" rx="14" fill="#4f46e5" />
      <path d="M32 14 49 23 32 32 15 23Z" fill="#fff" />
      <path d="M15 23 32 32V51L15 42Z" fill="#e0e7ff" />
      <path d="M32 32 49 23V42L32 51Z" fill="#c7d2fe" />
    </svg>
  );
}
