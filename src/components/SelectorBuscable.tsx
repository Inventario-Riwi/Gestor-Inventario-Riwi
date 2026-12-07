import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search } from 'lucide-react';

import { coincide } from '../lib/buscar';

/**
 * Un desplegable con buscador, para las listas largas: colaboradores (cientos)
 * y equipos (más de novecientos).
 *
 * Sustituye a un `<select>` nativo sin cambiar lo que se elige: recibe el mismo
 * `valor` y llama a `onCambiar` con el mismo id. Lo que añade es poder escribir
 * «garcia riwi» en vez de bajar por la lista (`lib/buscar.ts`).
 *
 * El panel se pinta en un portal con posición fija, y no colgando del botón:
 * dentro de una tabla con scroll horizontal (Licencias) o de un modal animado
 * con `transform` (Onboarding) un panel `absolute` saldría recortado o
 * descolocado.
 */

export interface OpcionBuscable {
  valor: string;
  /** Lo que se ve en el botón y en negrita en la lista. */
  etiqueta: string;
  /** Segunda línea, más tenue: cargo, empresa, serial… */
  detalle?: string;
  /** Texto extra por el que también se encuentra sin enseñarlo (cédula, correo). */
  claves?: (string | null | undefined)[];
}

interface Props {
  opciones: OpcionBuscable[];
  valor: string;
  onCambiar: (valor: string) => void;
  /** Texto del botón cuando no hay nada elegido. */
  placeholder?: string;
  /**
   * Si se pasa, la lista empieza con una opción que vale `''` (lo que hacía la
   * primera `<option value="">` del select): «Sin asignar», «nadie»…
   */
  opcionVacia?: string;
  /** Pista dentro del buscador. */
  pista?: string;
  id?: string;
  disabled?: boolean;
  /** Clases del botón, para que encaje con el formulario donde va. */
  claseBoton?: string;
  /** El panel: `app` usa los tokens de la paleta; `claro`, los modales blancos. */
  tema?: 'app' | 'claro';
}

/**
 * Cuántas filas se pintan a la vez. Con 938 equipos pintar todas cuesta y nadie
 * las recorre: a partir de aquí se pide afinar la búsqueda.
 */
const MAXIMO_VISIBLE = 150;

const ESTILOS = {
  app: {
    panel: 'bg-surface border-line text-ink',
    buscador: 'bg-surface-alt border-line text-ink placeholder:text-ink-muted focus:border-brand',
    activa: 'bg-brand-subtle',
    tenue: 'text-ink-muted',
    marca: 'text-brand',
  },
  claro: {
    panel: 'bg-white border-slate-200 text-slate-900',
    buscador: 'bg-slate-50 border-slate-200 text-slate-900 placeholder:text-slate-400 focus:border-blue-600',
    activa: 'bg-blue-50',
    tenue: 'text-slate-500',
    marca: 'text-blue-600',
  },
} as const;

export const SelectorBuscable: React.FC<Props> = ({
  opciones,
  valor,
  onCambiar,
  placeholder = '— elegir —',
  opcionVacia,
  pista = 'Escribe para buscar…',
  id,
  disabled,
  claseBoton = 'w-full bg-surface-alt border border-line rounded-lg px-3 py-2 text-xs text-ink focus:outline-none focus:border-brand',
  tema = 'app',
}) => {
  const [abierto, setAbierto] = useState(false);
  const [consulta, setConsulta] = useState('');
  const [activa, setActiva] = useState(0);
  const [posicion, setPosicion] = useState<{ top: number; left: number; width: number; arriba: boolean }>();

  const boton = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const lista = useRef<HTMLUListElement>(null);
  const estilo = ESTILOS[tema];

  const todas = useMemo<OpcionBuscable[]>(
    () => (opcionVacia !== undefined ? [{ valor: '', etiqueta: opcionVacia }, ...opciones] : opciones),
    [opciones, opcionVacia],
  );

  const filtradas = useMemo(
    () =>
      todas.filter((o) =>
        // La opción vacía no se busca: es una salida, siempre a mano.
        o.valor === '' ? !consulta.trim() : coincide([o.etiqueta, o.detalle, ...(o.claves ?? [])], consulta),
      ),
    [todas, consulta],
  );
  const pintadas = filtradas.slice(0, MAXIMO_VISIBLE);

  const elegida = todas.find((o) => o.valor === valor);

  /** Coloca el panel bajo el botón, o encima si abajo no cabe. */
  const colocar = () => {
    const r = boton.current?.getBoundingClientRect();
    if (!r) return;
    const alto = 320;
    const arriba = window.innerHeight - r.bottom < alto && r.top > window.innerHeight - r.bottom;
    setPosicion({
      top: arriba ? r.top - 4 : r.bottom + 4,
      left: Math.min(r.left, window.innerWidth - Math.max(r.width, 280) - 8),
      width: Math.max(r.width, 280),
      arriba,
    });
  };

  useLayoutEffect(() => {
    if (!abierto) return;
    colocar();
    // Con `capture`: el scroll de cualquier contenedor, no solo el de la ventana,
    // movería el botón y dejaría el panel flotando en otro sitio.
    window.addEventListener('scroll', colocar, true);
    window.addEventListener('resize', colocar);
    return () => {
      window.removeEventListener('scroll', colocar, true);
      window.removeEventListener('resize', colocar);
    };
  }, [abierto]);

  // Clic fuera cierra. Dentro del botón o del panel, no.
  useEffect(() => {
    if (!abierto) return;
    const fuera = (ev: MouseEvent) => {
      const t = ev.target as Node;
      if (!boton.current?.contains(t) && !panel.current?.contains(t)) setAbierto(false);
    };
    document.addEventListener('mousedown', fuera);
    return () => document.removeEventListener('mousedown', fuera);
  }, [abierto]);

  // Al abrir, la fila activa es la elegida: así Enter sin escribir no cambia nada.
  useEffect(() => {
    if (abierto) {
      setConsulta('');
      setActiva(Math.max(0, todas.findIndex((o) => o.valor === valor)));
    }
    // Solo al abrir: recalcular con cada cambio de `valor` movería la fila bajo el cursor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [abierto]);

  // La fila activa siempre a la vista al moverse con las flechas.
  useEffect(() => {
    lista.current?.querySelector<HTMLElement>(`[data-indice="${activa}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [activa, abierto]);

  const elegir = (o: OpcionBuscable) => {
    onCambiar(o.valor);
    setAbierto(false);
    boton.current?.focus();
  };

  const teclas = (ev: React.KeyboardEvent) => {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      setActiva((a) => Math.min(a + 1, pintadas.length - 1));
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      setActiva((a) => Math.max(a - 1, 0));
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      if (pintadas[activa]) elegir(pintadas[activa]);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      setAbierto(false);
      boton.current?.focus();
    } else if (ev.key === 'Tab') {
      setAbierto(false);
    }
  };

  return (
    <>
      <button
        ref={boton}
        id={id}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={abierto}
        onClick={() => setAbierto((a) => !a)}
        onKeyDown={(ev) => {
          // Desde el botón cerrado, flecha abajo o escribir abre, como un select.
          if (!abierto && (ev.key === 'ArrowDown' || (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey))) {
            ev.preventDefault();
            setAbierto(true);
            if (ev.key.length === 1) setTimeout(() => setConsulta(ev.key), 0);
          }
        }}
        className={`${claseBoton} flex items-center justify-between gap-2 text-left disabled:opacity-60`}
      >
        <span className={`truncate ${elegida ? '' : estilo.tenue}`}>
          {elegida ? (
            <>
              {elegida.etiqueta}
              {elegida.detalle && <span className={estilo.tenue}> · {elegida.detalle}</span>}
            </>
          ) : (
            placeholder
          )}
        </span>
        <ChevronDown className={`w-3.5 h-3.5 shrink-0 ${estilo.tenue}`} />
      </button>

      {abierto &&
        posicion &&
        createPortal(
          <div
            ref={panel}
            style={{
              position: 'fixed',
              left: posicion.left,
              width: posicion.width,
              ...(posicion.arriba
                ? { bottom: window.innerHeight - posicion.top }
                : { top: posicion.top }),
            }}
            className={`z-[1000] border rounded-lg shadow-xl p-2 text-xs ${estilo.panel}`}
          >
            <div className="relative mb-1.5">
              <Search className={`w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 ${estilo.tenue}`} />
              <input
                autoFocus
                value={consulta}
                onChange={(e) => {
                  setConsulta(e.target.value);
                  setActiva(0);
                }}
                onKeyDown={teclas}
                placeholder={pista}
                aria-label={pista}
                className={`w-full pl-8 pr-2 py-1.5 border rounded-md focus:outline-none ${estilo.buscador}`}
              />
            </div>

            <ul ref={lista} role="listbox" className="max-h-64 overflow-y-auto">
              {pintadas.length === 0 && (
                <li className={`px-2.5 py-2 ${estilo.tenue}`}>Nada cuadra con «{consulta}».</li>
              )}
              {pintadas.map((o, i) => (
                <li
                  key={o.valor || '__vacia'}
                  data-indice={i}
                  role="option"
                  aria-selected={o.valor === valor}
                  onMouseEnter={() => setActiva(i)}
                  onMouseDown={(ev) => ev.preventDefault()}
                  onClick={() => elegir(o)}
                  className={`flex items-start gap-2 px-2.5 py-1.5 rounded-md cursor-pointer ${
                    i === activa ? estilo.activa : ''
                  }`}
                >
                  <Check
                    className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${o.valor === valor ? estilo.marca : 'invisible'}`}
                  />
                  <span className="min-w-0">
                    <span className={`block truncate ${o.valor === '' ? `italic ${estilo.tenue}` : 'font-medium'}`}>
                      {o.etiqueta}
                    </span>
                    {o.detalle && <span className={`block truncate ${estilo.tenue}`}>{o.detalle}</span>}
                  </span>
                </li>
              ))}
            </ul>

            <p className={`px-2.5 pt-1.5 mt-1 border-t border-current/10 ${estilo.tenue}`}>
              {filtradas.length > MAXIMO_VISIBLE
                ? `${MAXIMO_VISIBLE} de ${filtradas.length}: escribe más para afinar.`
                : `${filtradas.filter((o) => o.valor !== '').length} de ${opciones.length}`}
            </p>
          </div>,
          document.body,
        )}
    </>
  );
};

/** Lo común de los selectores de colaborador: nombre, y debajo cargo y empresa. */
export const opcionesDeEmpleados = (
  empleados: readonly {
    id: string;
    nombre: string;
    cargo?: string | null;
    empresa?: string | null;
    cedula?: string | null;
    email_corporativo?: string | null;
    area?: string | null;
  }[],
): OpcionBuscable[] =>
  empleados.map((e) => ({
    valor: e.id,
    etiqueta: e.nombre,
    detalle: [e.cargo, e.empresa].filter(Boolean).join(' · ') || undefined,
    claves: [e.cedula, e.email_corporativo, e.area],
  }));
