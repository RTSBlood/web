// @ts-check
import { readOrigins, ruleIsActive } from './rules.js';

const state = document.getElementById('state');
const list = document.getElementById('origins');
const manage = document.getElementById('manage');

manage?.addEventListener('click', () => {
  chrome.runtime.openOptionsPage().catch(() => undefined);
});

async function render() {
  const [origins, active] = await Promise.all([readOrigins(), ruleIsActive()]);
  if (state) {
    if (origins.length === 0) {
      state.textContent = 'Aucune adresse autorisée : les téléchargements passent par votre serveur.';
    } else if (active) {
      state.textContent = `Accès direct au CDN activé pour ${origins.length === 1 ? 'une adresse' : `${origins.length} adresses`}.`;
    } else {
      state.textContent = 'La règle d’accès est inactive : rouvrez les options pour la rétablir.';
    }
  }
  list?.replaceChildren(
    ...origins.map((origin) => {
      const item = document.createElement('li');
      item.textContent = origin;
      return item;
    }),
  );
}

render().catch((cause) => {
  if (state) {
    state.textContent = `État indisponible : ${String(cause)}`;
  }
});
