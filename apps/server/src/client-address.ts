import { isIP } from 'node:net';

/** Les huit groupes de 16 bits d'une adresse IPv6 valide. */
function groupsOf(address: string): number[] {
  // L'analyseur d'URL donne la forme canonique : minuscules, IPv4 finale convertie en hexadécimal.
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const [head = '', tail = ''] = canonical.split('::');
  const parse = (text: string): number[] => (text === '' ? [] : text.split(':').map((group) => Number.parseInt(group, 16)));
  const start = parse(head);
  const end = parse(tail);
  return [...start, ...Array.from({ length: 8 - start.length - end.length }, () => 0), ...end];
}

/**
 * Réseau d'un visiteur, pour les limites par adresse : l'adresse IPv4, ou le préfixe /64 en IPv6 (un
 * abonné y dispose d'un bloc entier). Une adresse IPv4 écrite en IPv6 (`::ffff:…`) redevient une IPv4.
 */
export function clientNetwork(address: string | undefined): string {
  const text = (address ?? '').replace(/%.*$/, '');
  const version = isIP(text);
  if (version === 4) {
    return text;
  }
  if (version !== 6) {
    return 'inconnu';
  }
  const groups = groupsOf(text);
  if (groups[5] === 0xffff && groups.slice(0, 5).every((group) => group === 0)) {
    return groups
      .slice(6)
      .flatMap((group) => [group >> 8, group & 0xff])
      .join('.');
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(':')}::/64`;
}
