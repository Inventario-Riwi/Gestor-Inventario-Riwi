import React from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';

/**
 * Lo que se ve cuando un componente falla al dibujarse.
 *
 * Sin esto, React desmonta la aplicación entera y la página se queda en
 * blanco: pasaba en producción al guardar (16-dic-2026), el cambio sí se
 * guardaba, y la única salida era recargar sin saber qué había fallado.
 *
 * Con la barrera, falla solo lo que está dentro —una vista, una ventana— y lo
 * demás sigue en pantalla. El aviso enseña el mensaje del error para que quien
 * lo ve pueda copiarlo sin abrir la consola.
 *
 * No hay que contar con que el mensaje sea inofensivo, pero el que llega aquí
 * es el de un fallo de dibujo en el navegador de quien ya tiene sesión: no sale
 * de su pantalla ni se envía a ningún sitio.
 *
 * Es una clase porque React solo atrapa errores de dibujo con
 * `componentDidCatch`/`getDerivedStateFromError`, que no tienen versión hook.
 */
interface Props {
  /** Dónde está, para el título del aviso: «esta pantalla», «esta ventana». */
  donde?: string;
  /** Qué hacer al pulsar «Cerrar» en una ventana, en vez de recargar la página. */
  onCerrar?: () => void;
  children: React.ReactNode;
}

interface Estado {
  error: Error | null;
}

export class BarreraErrores extends React.Component<Props, Estado> {
  state: Estado = { error: null };

  static getDerivedStateFromError(error: unknown): Estado {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo) {
    // A la consola, completo, para quien sí la abra.
    console.error('[BarreraErrores]', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const contenido = (
      <div
        role="alert"
        className="bg-surface border border-danger/40 rounded-xl p-6 space-y-4 shadow-sm max-w-2xl mx-auto mt-6"
      >
        <div className="flex items-start gap-3">
          <span className="shrink-0 rounded-full p-2 bg-danger/10 text-danger">
            <AlertTriangle className="w-5 h-5" />
          </span>
          <div className="space-y-1.5 min-w-0">
            <h2 className="text-base font-semibold text-ink">
              Algo falló al mostrar {this.props.donde ?? 'esta pantalla'}
            </h2>
            <p className="text-sm text-ink-muted">
              Recarga para seguir. Si estabas guardando algo, comprueba al recargar que el cambio
              esté. Si vuelve a pasar, copia el texto del recuadro y envíalo a soporte.
            </p>
          </div>
        </div>

        <pre className="text-xs bg-surface-alt border border-line rounded-lg p-3 whitespace-pre-wrap break-words text-ink select-all">
          {error.message || error.name}
        </pre>

        <div className="flex justify-end gap-2">
          {this.props.onCerrar && (
            <button
              type="button"
              onClick={() => {
                this.setState({ error: null });
                this.props.onCerrar?.();
              }}
              className="px-3 py-1.5 text-sm border border-line rounded-lg text-ink-muted hover:bg-surface-alt"
            >
              Cerrar
            </button>
          )}
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg font-medium text-white bg-brand hover:bg-brand-hover"
          >
            <RotateCw className="w-4 h-4" />
            Recargar
          </button>
        </div>
      </div>
    );

    // Dentro de una ventana, el aviso va sobre el fondo oscuro de siempre:
    // si no, quedaría pintado detrás de nada, en el sitio de la ventana rota.
    return this.props.onCerrar ? (
      <div className="fixed inset-0 bg-slate-900/50 z-[80] flex items-center justify-center p-4">
        {contenido}
      </div>
    ) : (
      contenido
    );
  }
}
