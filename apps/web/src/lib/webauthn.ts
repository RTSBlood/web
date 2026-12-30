/**
 * WebAuthn natif : `PublicKeyCredential.parseCreationOptionsFromJSON` / `parseRequestOptionsFromJSON`
 * / `toJSON()` quand le navigateur les offre, sinon conversion base64url manuelle (aucune dépendance).
 */
import { decodeBase64Url } from '@disbox/shared';

type Json = Record<string, unknown>;

interface PublicKeyCredentialStatic {
  parseCreationOptionsFromJSON?: (options: Json) => PublicKeyCredentialCreationOptions;
  parseRequestOptionsFromJSON?: (options: Json) => PublicKeyCredentialRequestOptions;
  getClientCapabilities?: () => Promise<Record<string, boolean | undefined>>;
  signalUnknownCredential?: (options: { rpId: string; credentialId: string }) => Promise<void>;
  signalAllAcceptedCredentials?: (options: { rpId: string; userId: string; allAcceptedCredentialIds: string[] }) => Promise<void>;
}

function statics(): PublicKeyCredentialStatic | null {
  return typeof PublicKeyCredential === 'function' ? (PublicKeyCredential as unknown as PublicKeyCredentialStatic) : null;
}

/** Les passkeys exigent un contexte sécurisé (HTTPS ou localhost) et un navigateur qui les prend en charge. */
export function webAuthnAvailable(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext && statics() !== null && typeof navigator.credentials?.get === 'function';
}

export async function conditionalGetAvailable(): Promise<boolean> {
  const capabilities = await statics()?.getClientCapabilities?.().catch(() => null);
  return capabilities?.conditionalGet === true;
}

export function encodeBase64Url(data: ArrayBuffer | ArrayBufferView): string {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function descriptors(list: unknown): PublicKeyCredentialDescriptor[] | undefined {
  return Array.isArray(list)
    ? (list as Json[]).map((item) => ({
        type: 'public-key',
        id: decodeBase64Url(String(item.id)),
        ...(Array.isArray(item.transports) ? { transports: item.transports as AuthenticatorTransport[] } : {}),
      }))
    : undefined;
}

export function parseCreationOptions(json: Json): PublicKeyCredentialCreationOptions {
  const native = statics()?.parseCreationOptionsFromJSON;
  if (native) {
    return native(json);
  }
  const user = json.user as Json;
  return {
    ...(json as unknown as PublicKeyCredentialCreationOptions),
    challenge: decodeBase64Url(String(json.challenge)),
    user: { ...(user as unknown as PublicKeyCredentialUserEntity), id: decodeBase64Url(String(user.id)) },
    ...(json.excludeCredentials ? { excludeCredentials: descriptors(json.excludeCredentials) ?? [] } : {}),
  };
}

export function parseRequestOptions(json: Json): PublicKeyCredentialRequestOptions {
  const native = statics()?.parseRequestOptionsFromJSON;
  if (native) {
    return native(json);
  }
  const allow = descriptors(json.allowCredentials);
  return {
    ...(json as unknown as PublicKeyCredentialRequestOptions),
    challenge: decodeBase64Url(String(json.challenge)),
    ...(allow ? { allowCredentials: allow } : {}),
  };
}

/** Échec de l'invite du navigateur, prêt à être affiché ; `null` si l'utilisateur a renoncé. */
export function promptError(error: unknown, rpId: string): Error | null {
  const name = error instanceof DOMException ? error.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'AbortError':
      return null;
    case 'SecurityError':
      return new Error(`Les clés d’accès de ce Disbox ne fonctionnent qu’à son adresse publique (${rpId}) : ouvrez-le à cette adresse.`, { cause: error });
    case 'InvalidStateError':
      return new Error('Cette clé d’accès est déjà enregistrée sur Disbox.', { cause: error });
    case 'ConstraintError':
      return new Error('Cet appareil ne peut pas vérifier votre identité (code, empreinte ou visage) : réglez un code sur la clé ou prenez-en une autre.', {
        cause: error,
      });
    default:
      return error instanceof Error ? error : new Error('Le navigateur a refusé la clé d’accès.', { cause: error });
  }
}

/** Encode la réponse du navigateur pour le serveur (format JSON de WebAuthn niveau 3). */
export function credentialToJSON(credential: PublicKeyCredential): Json {
  const withJson = credential as unknown as { toJSON?: () => Json };
  if (typeof withJson.toJSON === 'function') {
    return withJson.toJSON();
  }
  const response = credential.response as AuthenticatorResponse & {
    attestationObject?: ArrayBuffer;
    authenticatorData?: ArrayBuffer;
    signature?: ArrayBuffer;
    userHandle?: ArrayBuffer | null;
    getTransports?: () => string[];
  };
  return {
    id: credential.id,
    rawId: encodeBase64Url(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
    clientExtensionResults: credential.getClientExtensionResults(),
    response: {
      clientDataJSON: encodeBase64Url(response.clientDataJSON),
      ...(response.attestationObject ? { attestationObject: encodeBase64Url(response.attestationObject) } : {}),
      ...(response.getTransports ? { transports: response.getTransports() } : {}),
      ...(response.authenticatorData ? { authenticatorData: encodeBase64Url(response.authenticatorData) } : {}),
      ...(response.signature ? { signature: encodeBase64Url(response.signature) } : {}),
      ...(response.userHandle ? { userHandle: encodeBase64Url(response.userHandle) } : {}),
    },
  };
}

/** Prévient le gestionnaire de mots de passe qu'une clé n'existe plus côté serveur (si l'API Signal existe). */
export async function signalUnknownCredential(rpId: string, credentialId: string): Promise<void> {
  try {
    await statics()?.signalUnknownCredential?.({ rpId, credentialId });
  } catch (error) {
    // Synchronisation facultative : son échec ne gêne personne.
    console.warn('Gestionnaire de mots de passe non prévenu :', error);
  }
}

/** Aligne le gestionnaire de mots de passe sur la liste des clés acceptées (si l'API Signal existe). */
export async function signalAcceptedCredentials(rpId: string, userId: string, ids: string[]): Promise<void> {
  try {
    await statics()?.signalAllAcceptedCredentials?.({ rpId, userId, allAcceptedCredentialIds: ids });
  } catch (error) {
    console.warn('Gestionnaire de mots de passe non synchronisé :', error);
  }
}
