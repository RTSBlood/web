import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { buildContentSecurityPolicy, inlineScriptHashes } from '../src/security.ts';

describe('CSP par empreintes', () => {
  const inline = 'try{document.title="x"}catch(e){}';
  const html = `<head><script>${inline}</script><script type="module" src="/assets/app.js"></script><script> </script></head>`;

  it('ne retient que les scripts en ligne non vides', () => {
    assert.deepEqual(inlineScriptHashes(html), [createHash('sha256').update(inline).digest('base64')]);
  });

  it("ajoute les empreintes à script-src sans autoriser 'unsafe-inline'", () => {
    const csp = buildContentSecurityPolicy(inlineScriptHashes(html));
    const scriptSrc = csp.split('; ').find((directive) => directive.startsWith('script-src')) ?? '';
    assert.match(scriptSrc, /^script-src 'self' 'sha256-[A-Za-z0-9+/=]+'$/);
    assert.ok(!csp.includes('unsafe-inline'));
  });
});
