import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';

import type {
  CatalogoTransiciones,
  EmpleadoConConteo,
  EquipoConMotivos,
  Operacion,
  Prestatario,
  Sede,
} from '../types';
import { esPrestamoEnActa, PRESTATARIOS } from '../types';
import { etiquetaEmpresa } from '../lib/empresas';
import { api, ErrorApi } from '../lib/api';
import { useConfirmacion } from './Confirmacion';
import { nombreVisible } from '../lib/nombre-equipo';
import { opcionesDeEmpleados, SelectorBuscable } from './SelectorBuscable';

/**
 * Los botones de las mutaciones, en el detalle de un equipo.
 *
 * ============================================================================
 * ESTE COMPONENTE NO SABE QUÉ TRANSICIONES SON LEGALES, Y NO DEBE SABERLO.
 * ============================================================================
 *
 * Qué se puede hacer con un equipo en estado X es `catalogo.por_estado[X]`, que
 * viene de `GET /api/transiciones` y sale de la misma tabla que decide el 409:
 * `db/transiciones.ts`. Un `if (equipo.estado === 'Disponible')` aquí sería una
 * segunda tabla de transiciones, y las dos se separarían sin que nadie lo note
 * —un botón que siempre da 409, o una operación sin botón.
 *
 * Existe porque las seis operaciones se construyeron en la etapa 5 y ninguna
 * tenía punto de entrada: solo se podían ejecutar por `curl`. Es el mismo
 * patrón que el estado de error de `InventoryView`, código correcto e
 * inalcanzable. Y con consecuencia: quien no encuentra cómo dar de baja un
 * equipo termina pidiendo que se lo cambien en la base a mano.
 */

/**
 * Qué hace cada operación de un clic, para la ventana de confirmación.
 *
 * Solo texto: si la operación existe y cuándo es legal lo sigue diciendo el
 * servidor. `explicacion` del catálogo no sirve aquí porque cuenta cuándo NO
 * se puede, que es lo que dice el 409.
 */
const QUE_HACE: Partial<Record<Operacion, string>> = {
  devolver: 'Deja de estar a nombre de su responsable y queda disponible.',
  reservar: 'Queda apartado: no se ofrece para asignar hasta que se libere.',
  liberar: 'Deja de estar reservado y vuelve a quedar disponible.',
  recuperar_prestamo: 'La empresa a la que se prestó lo devuelve, y queda disponible.',
  revertir_baja:
    'La baja fue un error: el equipo vuelve a circulación y queda disponible para asignarlo.',
};

interface AccionesEquipoProps {
  equipo: EquipoConMotivos;
  /** Para refrescar el listado y los conteos de fuera. */
  onHecho: (equipo: EquipoConMotivos) => void;
}

export const AccionesEquipo: React.FC<AccionesEquipoProps> = ({ equipo, onHecho }) => {
  const [catalogo, setCatalogo] = useState<CatalogoTransiciones | null>(null);
  const [empleados, setEmpleados] = useState<EmpleadoConConteo[]>([]);
  const [sedes, setSedes] = useState<Sede[]>([]);
  const [errorCatalogo, setErrorCatalogo] = useState<string | null>(null);

  /** La operación cuyo formulario está abierto, si alguna lo necesita. */
  const [abierta, setAbierta] = useState<Operacion | null>(null);
  const [empleadoId, setEmpleadoId] = useState('');
  const [sedeId, setSedeId] = useState('');
  const [prestadoA, setPrestadoA] = useState<'' | Prestatario>('');
  /** El formulario de «Cambiar quién lo tiene», en un equipo ya prestado. */
  const [cambiandoTenedor, setCambiandoTenedor] = useState(false);
  /**
   * «¿Lo devolvió de verdad?».
   *
   * Reasignar escribe una `Devolución` en el historial, y una devolución es un
   * hecho físico: alguien tuvo que entregar el portátil. Sin esta casilla, el
   * atajo convertiría ese hecho en un paso de formulario que se pasa sin leer,
   * y el historial diría que hubo una entrega que quizá no ocurrió.
   */
  const [devuelto, setDevuelto] = useState(false);
  const [transportadora, setTransportadora] = useState('');
  const [guia, setGuia] = useState('');
  const [fechaEstimada, setFechaEstimada] = useState('');

  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ventana, preguntar] = useConfirmacion();

  useEffect(() => {
    let vigente = true;
    Promise.all([api.transiciones(), api.empleadosActivos(), api.sedes()])
      .then(([t, e, s]) => {
        if (!vigente) return;
        setCatalogo(t);
        setEmpleados(e.filas);
        setSedes(s.sedes);
      })
      .catch((e) => {
        if (!vigente) return;
        // Sin catálogo NO se pintan los botones. Es deliberado: pintarlos
        // adivinando pondría en pantalla operaciones que van a dar 409, y una
        // interfaz que ofrece lo que no se puede hacer es peor que una que no
        // ofrece nada.
        setErrorCatalogo(e instanceof ErrorApi ? e.message : 'No se pudieron cargar las acciones.');
      });
    return () => {
      vigente = false;
    };
  }, []);

  // Al cambiar de equipo se cierra lo que hubiera abierto: el formulario de
  // traslado de otro equipo no puede quedar en pantalla apuntando a este.
  useEffect(() => {
    setAbierta(null);
    setCambiandoTenedor(false);
    setError(null);
  }, [equipo.id]);

  if (errorCatalogo) {
    return (
      <p className="text-xs text-danger bg-danger/10 border border-danger/40 rounded-lg px-3 py-2">
        {errorCatalogo} Sin la tabla de operaciones no se muestran los botones, para no ofrecer
        lo que quizá no se pueda hacer.
      </p>
    );
  }
  if (!catalogo) {
    return <p className="text-xs text-ink-muted">Cargando acciones…</p>;
  }

  /**
   * Qué se puede hacer, según el equipo sea asignable o no (D44).
   *
   * Las dos listas vienen hechas del servidor y aquí solo se elige cuál mirar.
   * Filtrar a mano sobre `por_estado` sería escribir la regla por segunda vez,
   * y la primera está en `db/transiciones.ts`.
   */
  const posibles =
    (equipo.asignable === false
      ? catalogo.por_estado_no_asignable[equipo.estado]
      : equipo.uso_exclusivo
        ? catalogo.por_estado_uso[equipo.uso_exclusivo][equipo.estado]
        : catalogo.por_estado[equipo.estado]) ?? [];
  const de = (op: Operacion) => catalogo.operaciones.find((o) => o.operacion === op)!;

  // Las que tienen endpoint propio se pintan como botón; las que las dispara
  // el flujo de partes, no. La separación la decide el servidor con `disparo`,
  // igual que decide cuáles son legales: una lista aquí sería otra vez la
  // segunda tabla contra la que avisa el bloque de arriba.
  const directas = posibles.filter((op) => de(op).disparo === 'directa');

  /** El equipo está en la sede Remoto (sin ciudad): en casa de alguien. */
  const enRemoto = sedes.some((s) => s.id === equipo.sede_id && s.ciudad === null);
  const porParte = posibles.filter((op) => de(op).disparo === 'parte');

  /**
   * Quién puede tener el equipo en la empresa que lo recibe: su gente, y los
   * que nadie ha clasificado aún (D28). La misma regla que `validarTenedor`
   * en el servidor, que es quien decide; aquí solo se evita ofrecer a alguien
   * que va a dar 400.
   */
  const candidatosEn = (empresa: string) =>
    empleados.filter((e) => e.empresa === empresa || e.empresa === 'Sin clasificar');
  const prestadoAHoy = equipo.prestado_a ?? '';
  /** La persona elegida en «Asignar», para avisar si será un préstamo (D57). */
  const receptor = empleados.find((e) => e.id === empleadoId) ?? null;

  const guardarTenedor = async () => {
    setEnviando(true);
    setError(null);
    try {
      const r = await api.fijarTenedor(equipo.id, empleadoId || null);
      setCambiandoTenedor(false);
      setEmpleadoId('');
      onHecho(r.equipo);
    } catch (e) {
      setError(e instanceof ErrorApi ? e.message : 'No se pudo cambiar quién lo tiene.');
    } finally {
      setEnviando(false);
    }
  };

  const ejecutar = async (op: Operacion) => {
    setEnviando(true);
    setError(null);
    try {
      let r;
      if (op === 'asignar') r = await api.asignar(equipo.id, empleadoId);
      else if (op === 'devolver') r = await api.devolver(equipo.id, null, enRemoto ? sedeId : null);
      // D57: recuperar un préstamo que está en casa de un remoto pide a qué sede
      // regresa, como devolver. El endpoint de devolver lo resuelve: devolver
      // un equipo prestado ES recuperarlo, y ese sí acepta la sede.
      else if (op === 'recuperar_prestamo' && enRemoto)
        r = await api.devolver(equipo.id, null, sedeId);
      else if (op === 'trasladar')
        r = await api.trasladar(equipo.id, sedeId, {
          transportadora: transportadora.trim() || null,
          guia: guia.trim() || null,
          fecha_estimada: fechaEstimada || null,
        });
      else if (op === 'prestar')
        r = await api.prestar(equipo.id, prestadoA as Prestatario, empleadoId || null);
      else if (op === 'reasignar') r = await api.reasignar(equipo.id, empleadoId);
      // Las que no piden ningún dato salen de la TABLA (`requiere: null`), no
      // de una lista escrita aquí. Esa lista existía, y «Recuperar de baja»
      // nació con botón y endpoint pero fuera de ella: el botón fallaba en el
      // navegador sin llegar al servidor (CLAUDE.md, la copia que se separa).
      else if (de(op).requiere === null && de(op).disparo === 'directa')
        r = await api.operacionSimple(equipo.id, op);
      // Una operación con `disparo: 'parte'` no llega hasta aquí —no se le
      // pinta botón— y si algún día llegara, mejor decirlo que inventarle un
      // endpoint que no existe.
      else throw new Error(`La operación «${op}» no se dispara desde aquí.`);

      setAbierta(null);
      setEmpleadoId('');
      setSedeId('');
      setPrestadoA('');
      setDevuelto(false);
      setTransportadora('');
      setGuia('');
      setFechaEstimada('');
      onHecho(r.equipo);
    } catch (e) {
      // El 409 del servidor ya trae el porqué y la salida ("puedes"). Se
      // enseña tal cual: reescribirlo aquí sería inventar una explicación
      // distinta de la que decide la regla.
      // Lo que no viene del servidor también dice qué pasó: un genérico aquí
      // fue lo que escondió que el botón ni siquiera llegaba a la API.
      setError(
        e instanceof ErrorApi
          ? e.message
          : `No se pudo completar la operación${e instanceof Error ? `: ${e.message}` : '.'}`,
      );
    } finally {
      setEnviando(false);
    }
  };

  /**
   * Las que piden un dato (a quién, a qué sede…) abren su formulario, y su
   * botón de aceptar ya es la confirmación. Las de un clic —devolver,
   * reservar, liberar, recuperar préstamo, dar de baja— preguntan antes: un
   * clic equivocado deja un movimiento en el historial que no se borra.
   */
  const pulsar = async (op: Operacion) => {
    setError(null);
    const t = de(op);
    // Devolver lo que está en casa de un remoto pide a qué sede regresa: el
    // formulario de abajo, cuyo botón ya es la confirmación.
    if (t.requiere || ((op === 'devolver' || op === 'recuperar_prestamo') && enRemoto)) {
      setAbierta(op);
      setCambiandoTenedor(false);
      setEmpleadoId('');
      return;
    }
    setAbierta(null);
    const quien = nombreVisible(equipo);
    const r = await preguntar({
      titulo: `¿${t.etiqueta} ${quien}?`,
      mensaje: t.irreversible ? (
        <>
          <strong className="text-ink">Queda fuera de circulación:</strong> sigue en el inventario
          con su historial completo. Si la baja fue un error, se recupera desde su ficha con «Recuperar de baja», y
          eso también queda en el historial.
        </>
      ) : (
        <>{QUE_HACE[op] ?? 'Cambia el estado del equipo.'} Queda registrado en su historial.</>
      ),
      confirmar: t.etiqueta,
      peligro: t.irreversible,
    });
    if (r === 'confirmar') await ejecutar(op);
  };

  return (
    <div className="space-y-3 pt-4 border-t border-line">
      {ventana}
      <p className="text-xs text-ink-muted">
        Operaciones disponibles con el equipo <strong className="text-ink">{equipo.estado}</strong>
      </p>

      {posibles.length === 0 ? (
        <p className="text-xs text-ink-muted border border-dashed border-line rounded-lg p-3">
          Ninguna operación sale de «{equipo.estado}».
          {catalogo.sin_operacion.includes(equipo.estado) &&
            ' A ese estado no llega ninguna operación, lo cual es un hueco del modelo y no una' +
              ' propiedad del equipo: convendría decirlo.'}
        </p>
      ) : directas.length === 0 ? null : (
        <div className="flex flex-wrap gap-2">
          {directas.map((op) => {
            const t = de(op);
            return (
              <button
                key={op}
                onClick={() => void pulsar(op)}
                disabled={enviando}
                title={t.explicacion}
                className={`px-3 py-1.5 text-sm rounded-lg border font-medium disabled:opacity-50 transition-[background-color,transform] duration-150 active:scale-[0.97] ${
                  op === 'revertir_baja'
                    ? // Verde navidad: es la salida de «De baja» y se busca de un vistazo.
                      'bg-[#146B3A] border-[#146B3A] text-white hover:bg-[#0F5A30]'
                    : t.irreversible
                      ? 'border-danger/50 text-danger hover:bg-danger/10'
                      : 'border-line text-ink hover:bg-surface-alt'
                } ${abierta === op ? 'ring-2 ring-brand/40' : ''}`}
              >
                {t.etiqueta}
              </button>
            );
          })}
          {/* No es una transición —el estado no cambia— y por eso no sale del
              catálogo: es el endpoint `/tenedor`, que solo vale en Prestado. */}
          {equipo.estado === 'Prestado' && equipo.prestado_a && (
            <button
              onClick={() => {
                setAbierta(null);
                setError(null);
                setEmpleadoId(equipo.empleado_id ?? '');
                setCambiandoTenedor(true);
              }}
              disabled={enviando}
              title="Quién lo usa en la empresa que lo recibió. No cambia el préstamo."
              className={`px-3 py-1.5 text-sm rounded-lg border font-medium disabled:opacity-50 transition-[background-color,transform] duration-150 active:scale-[0.97] border-line text-ink hover:bg-surface-alt ${cambiandoTenedor ? 'ring-2 ring-brand/40' : ''}`}
            >
              Cambiar quién lo tiene
            </button>
          )}
        </div>
      )}

      {cambiandoTenedor && (
        <div className="bg-surface-alt border border-line rounded-lg p-3 space-y-2">
          <label className="block text-xs font-medium text-ink">
            ¿Quién lo tiene en {prestadoAHoy}?
          </label>
          <SelectorBuscable
            opciones={opcionesDeEmpleados(candidatosEn(prestadoAHoy))}
            valor={empleadoId}
            onCambiar={setEmpleadoId}
            opcionVacia={`Nadie: queda libre en ${prestadoAHoy}`}
            placeholder={`Nadie: queda libre en ${prestadoAHoy}`}
            pista="Nombre, cargo o cédula…"
            claseBoton="w-full bg-surface border border-line rounded-lg px-3 py-2 text-sm text-ink focus:outline-none focus:border-brand"
          />
          <p className="text-[11px] text-ink-muted">
            Sigue prestado a {prestadoAHoy}. Solo cambia quién lo usa allí.
          </p>
          <Botonera
            enviando={enviando}
            puede={(empleadoId || null) !== (equipo.empleado_id ?? null)}
            onCancelar={() => setCambiandoTenedor(false)}
            onAceptar={() => void guardarTenedor()}
            texto="Guardar"
          />
        </div>
      )}

      {/* Las de mantenimiento se anuncian pero no se pulsan: enviar al taller
          es abrir un parte y volver es cerrarlo (D29). Callárselas dejaría el
          estado «En mantenimiento» sin explicación visible desde el equipo;
          pintarlas como botón daría un 404, que es lo que hacía antes. */}
      {porParte.map((op) => (
        <p
          key={op}
          className="text-xs text-ink-muted bg-surface-alt border border-line rounded-lg px-3 py-2"
        >
          <strong className="text-ink">{de(op).etiqueta}</strong> se hace desde Mantenimiento:{' '}
          {op === 'enviar_mantenimiento'
            ? 'abrir un parte manda el equipo al taller, en la misma transacción.'
            : 'cerrar el parte lo saca del taller, en la misma transacción.'}
        </p>
      ))}

      {error && (
        <p
          role="alert"
          className="text-sm text-danger bg-danger/10 border border-danger/40 rounded-lg px-3 py-2"
        >
          {error}
        </p>
      )}

      {/* Prestar: hace falta a quién, y no puede ser su propia empresa — la
          CHECK `equipos_prestado_a_no_es_su_empresa` lo rechazaría, y ofrecer
          en un desplegable lo que la base va a rebotar es la misma clase de
          botón inútil que el 404 de mantenimiento. */}
      {abierta === 'prestar' && (
        <div className="bg-surface-alt border border-line rounded-lg p-3 space-y-2">
          <label className="block text-xs font-medium text-ink">¿A qué empresa se le presta?</label>
          <select
            value={prestadoA}
            onChange={(e) => {
              setPrestadoA(e.target.value as '' | Prestatario);
              // La persona era de la empresa anterior: no se arrastra.
              setEmpleadoId('');
            }}
            className="w-full bg-surface border border-line rounded-lg px-3 py-2 text-sm text-ink"
          >
            <option value="">— elegir empresa —</option>
            {PRESTATARIOS.filter((e) => e !== equipo.empresa).map((e) => (
              <option key={e} value={e}>
                {e}
              </option>
            ))}
          </select>
          {prestadoA && (
            <>
              <label className="block text-xs font-medium text-ink pt-1">
                ¿Quién lo va a tener en {prestadoA}?
              </label>
              <SelectorBuscable
                opciones={opcionesDeEmpleados(candidatosEn(prestadoA))}
                valor={empleadoId}
                onCambiar={setEmpleadoId}
                opcionVacia={`Nadie todavía: queda libre en ${prestadoA}`}
                placeholder={`Nadie todavía: queda libre en ${prestadoA}`}
                pista="Nombre, cargo o cédula…"
                claseBoton="w-full bg-surface border border-line rounded-lg px-3 py-2 text-sm text-ink focus:outline-none focus:border-brand"
              />
            </>
          )}
          <p className="text-[11px] text-ink-muted">
            El equipo sigue siendo de {equipo.empresa}. Aparecerá en el inventario de las dos
            hasta que se recupere
            {prestadoA
              ? empleadoId
                ? ', a nombre de quien lo tiene.'
                : `, libre en ${prestadoA} hasta que se diga quién lo tiene.`
              : '.'}
          </p>
          <Botonera
            enviando={enviando}
            puede={Boolean(prestadoA)}
            onCancelar={() => setAbierta(null)}
            onAceptar={() => void ejecutar('prestar')}
            texto="Prestar"
          />
        </div>
      )}

      {/* Reasignar: a quién, y la pregunta que el atajo no puede saltarse.
          Va antes del desplegable a propósito: primero el hecho, después la
          decisión. */}
      {abierta === 'reasignar' && (
        <div className="bg-surface-alt border border-line rounded-lg p-3 space-y-2">
          <label className="flex items-start gap-2 text-xs text-ink">
            <input
              type="checkbox"
              checked={devuelto}
              onChange={(e) => setDevuelto(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              El equipo ya volvió de{' '}
              <strong>
                {empleados.find((e) => e.id === equipo.empleado_id)?.nombre ?? 'su responsable'}
              </strong>
              . Reasignar deja una devolución en el historial, y una devolución es algo que pasó de
              verdad.
            </span>
          </label>
          <label className="block text-xs font-medium text-ink pt-1">
            ¿A quién se le entrega ahora?
          </label>
          <select
            value={empleadoId}
            onChange={(e) => setEmpleadoId(e.target.value)}
            disabled={!devuelto}
            className="w-full bg-surface border border-line rounded-lg px-3 py-2 text-sm text-ink disabled:opacity-50"
          >
            <option value="">— elegir colaborador —</option>
            {empleados
              .filter((e) => e.id !== equipo.empleado_id)
              .map((e) => (
                <option key={e.id} value={e.id}>
                  {e.nombre}
                  {e.cargo ? ` — ${e.cargo}` : ''}
                </option>
              ))}
          </select>
          <p className="text-[11px] text-ink-muted">
            Quien lo tiene ahora no está en la lista: reasignar exige un responsable distinto.
          </p>
          <Botonera
            enviando={enviando}
            puede={devuelto && Boolean(empleadoId)}
            onCancelar={() => setAbierta(null)}
            onAceptar={() => void ejecutar('reasignar')}
            texto="Devolver y reasignar"
          />
        </div>
      )}

      {/* Asignar: hace falta a quién */}
      {abierta === 'asignar' && (
        <div className="bg-surface-alt border border-line rounded-lg p-3 space-y-2">
          <label className="block text-xs font-medium text-ink">¿A quién se le entrega?</label>
          <SelectorBuscable
            opciones={opcionesDeEmpleados(empleados)}
            valor={empleadoId}
            onCambiar={setEmpleadoId}
            placeholder="— elegir colaborador —"
            pista="Nombre, cargo, empresa o cédula…"
            claseBoton="w-full bg-surface border border-line rounded-lg px-3 py-2 text-sm text-ink focus:outline-none focus:border-brand"
          />
          {/* D57: la regla la aplica el servidor; esto solo avisa antes. */}
          {receptor && esPrestamoEnActa(equipo.empresa, receptor.empresa) && (
            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-300 rounded-lg px-3 py-1.5">
              Este equipo es de <strong>{etiquetaEmpresa(equipo.empresa)}</strong> y{' '}
              {receptor.nombre} es de <strong>{etiquetaEmpresa(receptor.empresa)}</strong>: queda
              registrado como <strong>préstamo</strong> a {etiquetaEmpresa(receptor.empresa)}, con{' '}
              {receptor.nombre} como quien lo tiene.
              {equipo.estado === 'Reservado' && ' Un préstamo solo sale de un equipo disponible: libera la reserva primero.'}
            </p>
          )}
          <Botonera
            enviando={enviando}
            puede={Boolean(empleadoId)}
            onCancelar={() => setAbierta(null)}
            onAceptar={() => void ejecutar('asignar')}
            texto="Asignar"
          />
        </div>
      )}

      {/* Trasladar: hace falta a dónde, y los datos del envío son opcionales */}
      {(abierta === 'devolver' || abierta === 'recuperar_prestamo') && enRemoto && (
        <div className="bg-surface-alt border border-line rounded-lg p-3 space-y-2">
          <label className="block text-xs font-medium text-ink">
            El equipo está en casa de {equipo.responsable_nombre ?? 'su responsable'}. ¿A qué sede
            regresa?
          </label>
          <select
            value={sedeId}
            onChange={(e) => setSedeId(e.target.value)}
            className="w-full bg-surface border border-line rounded-lg px-3 py-2 text-sm text-ink"
          >
            <option value="">Elegir sede…</option>
            {sedes
              .filter((s) => s.activa && s.ciudad !== null)
              .map((s) => (
                <option key={s.id} value={s.id}>
                  {s.nombre}
                </option>
              ))}
          </select>
          <p className="text-xs text-ink-muted">
            Queda disponible y viajando hacia esa sede. Cuando llegue, se confirma desde Sedes.
          </p>
          <Botonera
            enviando={enviando}
            puede={Boolean(sedeId)}
            onCancelar={() => setAbierta(null)}
            onAceptar={() => void ejecutar(abierta)}
            texto={abierta === 'recuperar_prestamo' ? 'Recuperar el préstamo' : 'Registrar devolución'}
          />
        </div>
      )}

      {abierta === 'trasladar' && (
        <div className="bg-surface-alt border border-line rounded-lg p-3 space-y-2">
          <label className="block text-xs font-medium text-ink">¿A qué sede va?</label>
          <select
            value={sedeId}
            onChange={(e) => setSedeId(e.target.value)}
            className="w-full bg-surface border border-line rounded-lg px-3 py-2 text-sm text-ink"
          >
            <option value="">— elegir sede —</option>
            {sedes
              // 0022: a una sede inactiva no se traslada; desde una, sí.
              .filter((s) => s.id !== equipo.sede_id && s.activa)
              .map((s) => (
                <option key={s.id} value={s.id}>
                  {s.nombre}
                </option>
              ))}
          </select>
          <div className="grid grid-cols-2 gap-2">
            <input
              value={transportadora}
              onChange={(e) => setTransportadora(e.target.value)}
              placeholder="Transportadora (opcional)"
              maxLength={120}
              className="bg-surface border border-line rounded-lg px-3 py-2 text-sm text-ink"
            />
            <input
              value={guia}
              onChange={(e) => setGuia(e.target.value)}
              placeholder="Guía (opcional)"
              maxLength={120}
              className="bg-surface border border-line rounded-lg px-3 py-2 text-sm text-ink"
            />
          </div>
          <input
            type="date"
            value={fechaEstimada}
            onChange={(e) => setFechaEstimada(e.target.value)}
            className="w-full bg-surface border border-line rounded-lg px-3 py-2 text-sm text-ink"
          />
          <p className="text-xs text-ink-muted">
            El equipo no cambia de sede al abrir el traslado: sigue donde está, y se mueve al
            confirmar la llegada desde Sedes.
          </p>
          <Botonera
            enviando={enviando}
            puede={Boolean(sedeId)}
            onCancelar={() => setAbierta(null)}
            onAceptar={() => void ejecutar('trasladar')}
            texto="Abrir traslado"
          />
        </div>
      )}

    </div>
  );
};

const Botonera: React.FC<{
  enviando: boolean;
  puede: boolean;
  onCancelar: () => void;
  onAceptar: () => void;
  texto: string;
  peligro?: boolean;
}> = ({ enviando, puede, onCancelar, onAceptar, texto, peligro }) => (
  <div className="flex justify-end gap-2">
    <button
      onClick={onCancelar}
      disabled={enviando}
      className="px-3 py-1.5 text-sm border border-line rounded-lg text-ink-muted hover:bg-surface disabled:opacity-50"
    >
      Cancelar
    </button>
    <button
      onClick={onAceptar}
      disabled={enviando || !puede}
      className={`px-3 py-1.5 text-sm rounded-lg text-white font-medium disabled:opacity-50 flex items-center gap-1.5 ${
        peligro ? 'bg-danger hover:opacity-90' : 'bg-brand hover:bg-brand-hover'
      }`}
    >
      {enviando && <Loader2 className="w-4 h-4 animate-spin" />}
      {texto}
    </button>
  </div>
);
