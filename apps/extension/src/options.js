// @ts-check
import { normalizeOrigin, permissionPattern, readOrigins, writeOrigins } from './rules.js';

/**
 * @template {HTMLElement} T
 * @param {string} id
 * @returns {T}
 */
function byId(id) {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Élément #${id} introuvable.`);
  }
  return /** @type {T} */ (element);
}

/** @type {HTMLUListElement} */
const list = byId('origins');
const empty = byId('empty');
/** @type {HTMLFormElement} */
const form = byId('add-form');
/** @type {HTMLInputElement} */
const input = byId('origin');
const error = byId('origin-error');
const status = byId('status');

/**
 * Le message d'erreur n'est relié au champ que lorsqu'il est affiché.
 * @param {string | null} message
 */
function showError(message) {
  error.textContent = message ?? '';
  error.hidden = message === null;
  input.setAttribute('aria-invalid', message === null ? 'false' : 'true');
  input.setAttribute('aria-describedby', message === null ? 'origin-help' : 'origin-help origin-error');
}

/** @param {string} origin */
async function removeOrigin(origin) {
  const origins = await readOrigins();
  await writeOrigins(origins.filter((item) => item !== origin));
  await chrome.permissions.remove({ origins: [permissionPattern(origin)] }).catch(() => false);
  status.textContent = `${origin} n’est plus autorisée.`;
  await render();
}

async function render() {
  const origins = await readOrigins();
  list.replaceChildren(
    ...origins.map((origin) => {
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = origin;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Retirer';
      remove.setAttribute('aria-label', `Retirer ${origin}`);
      remove.addEventListener('click', () => {
        removeOrigin(origin).catch((cause) => {
          status.textContent = `Impossible de retirer ${origin} : ${String(cause)}`;
        });
      });
      item.append(label, remove);
      return item;
    }),
  );
  empty.hidden = origins.length > 0;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const origin = normalizeOrigin(input.value);
  if (!origin) {
    showError('Adresse invalide : saisissez une adresse commençant par http:// ou https://.');
    input.focus();
    return;
  }
  showError(null);
  // La demande d'autorisation part directement du geste de l'utilisateur, sans attente préalable.
  const granted = await chrome.permissions.request({ origins: [permissionPattern(origin)] });
  if (!granted) {
    showError('Autorisation refusée : l’adresse n’a pas été ajoutée.');
    return;
  }
  const origins = await readOrigins();
  if (!origins.includes(origin)) {
    await writeOrigins([...origins, origin]);
  }
  input.value = '';
  status.textContent = `${origin} est autorisée. Rechargez l’onglet Disbox pour en profiter.`;
  await render();
});

input.addEventListener('input', () => {
  if (!error.hidden && normalizeOrigin(input.value)) {
    showError(null);
  }
});

render().catch((cause) => {
  status.textContent = `Lecture de la configuration impossible : ${String(cause)}`;
});
