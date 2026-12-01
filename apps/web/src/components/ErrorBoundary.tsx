import { Component, type ErrorInfo, type ReactNode } from 'react';

interface State {
  readonly error: Error | null;
}

/** Dernier rempart : une erreur de rendu affiche un écran clair au lieu d'une page blanche. */
export class ErrorBoundary extends Component<{ readonly children: ReactNode }, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Erreur dans l’interface', error, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) {
      return this.props.children;
    }
    return (
      <main className="fatal" role="alert">
        <h1>Une erreur inattendue est survenue</h1>
        <p>L’interface a rencontré un problème. Vos fichiers ne sont pas affectés.</p>
        <pre className="fatal-detail">{error.message}</pre>
        <button type="button" className="button primary" onClick={() => location.reload()}>
          Recharger la page
        </button>
      </main>
    );
  }
}
