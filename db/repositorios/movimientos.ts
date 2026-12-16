/**
 * Las mutaciones de estado de un equipo. Etapa 5.
 *
 * ============================================================================
 * REGLA 5 DEL PROYECTO: `equipos` Y `movimientos` EN LA MISMA TRANSACCIÓN.
 * ============================================================================
 *
 * Todo lo de aquí pasa dentro de un `bd.transaction`. No es una preferencia de
 * estilo: un equipo movido sin su movimiento pierde el historial que justifica
 * el proyecto, y un movimiento sin su equipo movido cuenta una historia que no
 * ocurrió. Las dos mitades son el mismo hecho.
 *
 * La auditoría (§5) entra en la misma transacción, no después. Si se dejara
 * para un paso posterior habría que volver a tocar las seis operaciones, y
 * mientras tanto existiría una ventana en la que la mutación cuajó y su rastro
 * no.
 *
 * `SELECT ... FOR UPDATE` sobre la fila antes de decidir: sin él, dos
 * peticiones simultáneas leen el mismo estado de partida, las dos consideran
 * legal su transición y las dos escriben. El CHECK de la base atrapa algunas
 * combinaciones —dos asignaciones a la vez— pero no todas: dos `baja` sobre el
 * mismo equipo pasarían las dos y dejarían dos movimientos `Baja`.
 */

import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import { db, type BD, type Ejecutor } from '../cliente.js';
import { empleados, equipos, movimientos, prestatario, sedes, usuariosApp } from '../esquema.js';
import {
  comprobarTransicion,
  EquipoNoAsignable,
  EquipoDeUsoExclusivo,
  bloqueadaPorUso,
  operacionesDesde,
  TransicionIlegal,
  type EstadoEquipo,
  type Operacion,
  type TipoMovimiento,
} from '../transiciones.js';
import * as repoAuditoria from './auditoria.js';
import { retirarMotivosResueltos, validarTenedor } from './equipos.js';
import {
  EquipoEnTraslado,
  sedeDe,
  sedeRemota,
  tieneTrasladoAbierto,
  trasladar,
  type Tx,
} from './traslados-internos.js';

// Se lanzaba desde aquí antes de D57 y las rutas lo buscan aquí.
export { EquipoEnTraslado };

/**
 * D57. ¿Entregar este equipo a esta persona es un préstamo?
 *
 * Lo es cuando el equipo es de una empresa conocida y la persona de OTRA. La
 * empresa de la persona tiene que ser también un prestatario posible: es a
 * quien se le presta. `Sin clasificar` no presta ni recibe —es la falta del
 * dato (D28)—, así que con ella se asigna como siempre.
 */
function prestatarioSiOtraEmpresa(
  empresaEquipo: string | null,
  empresaPersona: string | null,
): (typeof prestatario.enumValues)[number] | null {
  if (!empresaEquipo || !empresaPersona) return null;
  if (empresaEquipo === 'Sin clasificar' || empresaPersona === 'Sin clasificar') return null;
  if (empresaEquipo === empresaPersona) return null;
  return (prestatario.enumValues as readonly string[]).includes(empresaPersona)
    ? (empresaPersona as (typeof prestatario.enumValues)[number])
    : null;
}

/** Lo que la operación necesita saber además del equipo. */
export interface DatosMutacion {
  /**
   * Obligatorio en `asignar`. Opcional en `prestar`: quién lo tiene en la
   * empresa que lo recibe. Sin él, el equipo queda libre allí.
   */
  empleado_id?: string | null;
  /** Obligatorio en `trasladar`: a qué sede va. */
  sede_destino_id?: string | null;
  /** Obligatorio en `prestar`: a qué empresa se le presta (D32). */
  prestado_a?: (typeof prestatario.enumValues)[number] | null;
  observaciones?: string | null;
  /** Solo `trasladar`. Campos de D1, opcionales. */
  transportadora?: string | null;
  guia?: string | null;
  fecha_estimada?: string | null;
  /**
   * Interno: la operación es un paso de `reasignar`. La devolución de en medio
   * no vuelve a ninguna sede —el equipo pasa de mano en mano—, así que no pide
   * a dónde regresa. No lo acepta la API: lo pone la cadena.
   */
  en_cadena?: boolean;
}

export class EquipoNoEncontrado extends Error {}
export class FaltaDato extends Error {}

/** El id no corresponde a ningún movimiento. */
export class MovimientoNoEncontrado extends Error {}
/** Existe, pero no es un traslado: confirmar solo tiene sentido sobre uno. */
export class NoEsTraslado extends Error {}
/** Ya se confirmó. El trigger de `0001_reglas.sql` no deja reabrirlo. */
export class TrasladoYaConfirmado extends Error {}

/**
 * Lo que devuelve `mutar`. Escrito y no inferido: desde que `reasignar` es
 * compuesta, la función se llama a sí misma y TypeScript no puede inferir el
 * tipo de una recursión (TS7023).
 */
export interface ResultadoMutacion {
  /** Solo lo que el `returning` pide: id, tipo y fecha. */
  movimiento: { id: string; tipo: TipoMovimiento; fecha: Date };
  antes: Antes;
  despues: Antes;
  /**
   * Los motivos de revisión que la operación retiró al resolverlos.
   *
   * Va en el tipo y no solo en el objeto: sin declararlo, el campo existe en
   * ejecución y es invisible para quien llama — el mismo desajuste que tuvo
   * `Operacion` copiado a mano en `src/types.ts`, donde el servidor pasó a ocho
   * y el cliente se quedó en seis con `tsc` en verde.
   *
   * Vacío en la mayoría de las operaciones, que no resuelven ninguno.
   */
  motivos_retirados: readonly string[];
}

/** El estado del equipo antes de tocarlo. Lo que va a `auditoria.antes`. */
interface Antes {
  estado: EstadoEquipo;
  empleado_id: string | null;
  sede_id: string | null;
}

/**
 * Ejecuta una de las seis operaciones.
 *
 * Una sola función y no seis: lo único que cambia entre ellas es la fila de
 * `TRANSICIONES` y qué campos del movimiento se rellenan. Seis copias de este
 * cuerpo serían seis sitios donde olvidarse de la auditoría o del `FOR UPDATE`.
 */
export async function mutar(
  operacion: Operacion,
  equipoId: string,
  datos: DatosMutacion,
  contexto: { usuarioId: string; ip: string | null },
  // `Ejecutor` y no `BD`: desde la 5c, la emisión de un acta en modo «ejecutar»
  // llama aquí DENTRO de su propia transacción. Drizzle convierte la anidada en
  // un savepoint, así que un equipo que no se pueda mover aborta el acta entera
  // en vez de dejarla a medias.
  bd: Ejecutor = db,
): Promise<ResultadoMutacion> {
  return bd.transaction(async (tx) => {
    // FOR UPDATE: nadie más toca esta fila hasta que la transacción termine.
    const [actual] = await tx
      .select({
        id: equipos.id,
        estado: equipos.estado,
        empleado_id: equipos.empleado_id,
        sede_id: equipos.sede_id,
        prestado_a: equipos.prestado_a,
        // D44: si no se asigna, cuatro de las once operaciones no valen.
        asignable: equipos.asignable,
        // 0028. Préstamo interno / Eventos: del pool, no se entrega a nadie.
        uso_exclusivo: equipos.uso_exclusivo,
        etiqueta: equipos.etiqueta,
        serial: equipos.serial,
        // D57: de quién es, para saber si entregarlo es un préstamo.
        empresa: equipos.empresa,
      })
      .from(equipos)
      .where(eq(equipos.id, equipoId))
      .for('update');

    if (!actual) throw new EquipoNoEncontrado(equipoId);
    const nombreEquipo = actual.etiqueta ?? actual.serial ?? 'El equipo';

    /**
     * D57. Devolver un equipo prestado es recuperarlo.
     *
     * Quien lo tiene en préstamo lo devuelve igual que uno asignado —por el
     * botón, por el offboarding o por un acta de devolución—, y lo que tiene
     * que pasar es que vuelva a su empresa dueña. Antes de `comprobarTransicion`,
     * que con `devolver` sobre `Prestado` daría un 409.
     */
    if (operacion === 'devolver' && actual.estado === 'Prestado') {
      return mutar('recuperar_prestamo', equipoId, datos, contexto, tx);
    }

    // Lanza TransicionIlegal, que la capa HTTP traduce a 409.
    const t = comprobarTransicion(operacion, actual.estado);

    /**
     * D44. Antes de tocar nada.
     *
     * La CHECK de la base lo pararía igualmente —es ella la que sostiene la
     * regla—, pero lo haría con un error de constraint que la capa HTTP
     * traduciría a un 409 genérico sobre «violación de integridad». Aquí se
     * convierte en un mensaje que dice qué pasa y qué hacer.
     *
     * Y va DESPUÉS de `comprobarTransicion`: si la operación ni siquiera es
     * legal desde ese estado, eso es lo primero que hay que contar.
     */
    // 0028. Mismo lugar y misma razón que D44 de abajo: antes de tocar nada, y
    // con un mensaje que diga qué hacer en vez del 409 genérico de la CHECK.
    if (bloqueadaPorUso(operacion, actual.uso_exclusivo)) {
      throw new EquipoDeUsoExclusivo(
        operacion,
        actual.etiqueta ?? actual.serial ?? 'El equipo',
        actual.uso_exclusivo!,
      );
    }

    if (t.requiere_asignable && !actual.asignable) {
      throw new EquipoNoAsignable(
        operacion,
        actual.etiqueta ?? actual.serial ?? 'El equipo',
      );
    }

    /**
     * D57. Asignar a alguien de otra empresa es prestar.
     *
     * Después de las comprobaciones de `asignar` —estado, uso exclusivo,
     * infraestructura—, para que un equipo que no se podía asignar tampoco se
     * cuele como préstamo. Una sola regla aquí, y no una en cada camino que
     * asigna: el botón, el onboarding y el acta pasan todos por esta función.
     *
     * El préstamo sale solo de `Disponible` (D32). Un `Reservado` de otra
     * empresa se libera primero, y el 409 lo dice con el nombre del equipo.
     */
    if (operacion === 'asignar' && datos.empleado_id) {
      const [persona] = await tx
        .select({ empresa: empleados.empresa })
        .from(empleados)
        .where(eq(empleados.id, datos.empleado_id));
      const prestarA = prestatarioSiOtraEmpresa(actual.empresa, persona?.empresa ?? null);
      if (prestarA) {
        if (actual.estado !== 'Disponible') {
          throw new TransicionIlegal(
            'prestar',
            actual.estado,
            `${nombreEquipo} es de ${actual.empresa} y la persona es de ${prestarA}, así que ` +
              `se entrega como préstamo, y un préstamo solo sale de un equipo disponible. ` +
              `Libera la reserva primero.`,
            ['Disponible'],
            operacionesDesde(actual.estado),
          );
        }
        return mutar('prestar', equipoId, { ...datos, prestado_a: prestarA }, contexto, tx);
      }
    }

    // -----------------------------------------------------------------------
    // Las compuestas: se ejecutan como la cadena que dice la tabla
    // -----------------------------------------------------------------------
    //
    // `reasignar` es `devolver` + `asignar`. Se hace aquí y no en el endpoint
    // para que cada mitad pase por TODO lo de esta función: su comprobación de
    // transición, su `FOR UPDATE`, su movimiento y su fila de auditoría. Un
    // atajo que escribiera un solo movimiento «Reasignación» perdería que hubo
    // una devolución, y el historial es lo único que justifica el proyecto.
    //
    // La transacción es la de fuera: drizzle convierte la anidada en un
    // savepoint, así que si la segunda mitad no se puede hacer —la persona
    // destino no existe— la primera se deshace y el equipo NO se queda
    // devuelto a medias.
    if (t.compuesta) {
      if (t.requiere === 'empleado' && !datos.empleado_id) {
        throw new FaltaDato('Hay que decir a quién se le reasigna el equipo.');
      }
      // Reasignar a quien ya lo tiene no es una operación: son dos movimientos
      // que no cuentan nada y un historial con ruido. Se rechaza antes de
      // escribir la primera mitad.
      if (datos.empleado_id && datos.empleado_id === actual.empleado_id) {
        throw new FaltaDato(
          'El equipo ya está asignado a esa persona. Reasignar exige un responsable distinto.',
        );
      }

      let ultimo!: ResultadoMutacion;
      for (const paso of t.compuesta) {
        ultimo = await mutar(paso, equipoId, { ...datos, en_cadena: true }, contexto, tx);
      }

      // También aquí, y no solo en la rama de abajo.
      //
      // Los pasos de la cadena ya retiran lo suyo —`asignar` quita los cuatro
      // motivos de responsable—, así que esta llamada normalmente no encuentra
      // nada y no escribe. Está porque sin ella la entrada `reasignar` de la
      // tabla sería dato muerto: parecería declarada y no se consultaría nunca.
      // Es idempotente: si la cadena ya los quitó, borra cero filas y no audita.
      await retirarMotivosResueltos(equipoId, operacion, contexto, tx);
      return ultimo;
    }

    if (t.requiere === 'empleado' && !datos.empleado_id) {
      throw new FaltaDato('Hay que decir a quién se le asigna el equipo.');
    }
    if (t.requiere === 'sede' && !datos.sede_destino_id) {
      throw new FaltaDato('Hay que decir a qué sede se traslada el equipo.');
    }
    if (t.requiere === 'prestatario' && !datos.prestado_a) {
      throw new FaltaDato('Hay que decir a qué empresa se le presta el equipo.');
    }
    // Quién lo tiene en la empresa que lo recibe. Antes se perdía: `prestar`
    // dejaba el tenedor a NULL y solo se podía poner después, desde la bandeja
    // de revisión. Se valida aquí, antes de escribir, para que una persona de
    // otra empresa sea un 400 y no un préstamo a medias.
    const tenedor = t.hacia === 'Prestado' ? (datos.empleado_id ?? null) : null;
    if (tenedor) await validarTenedor(tx, tenedor, datos.prestado_a ?? null);

    // -----------------------------------------------------------------------
    // 0. Remotos: el equipo va donde vive su responsable
    // -----------------------------------------------------------------------
    //
    // Se decide aquí, ANTES de escribir nada, para que un dato que falta sea
    // un 400 limpio y no media operación deshecha.
    //
    // - Asignar a alguien en Remoto lleva el equipo a la sede Remoto: se le
    //   entrega en su casa. Queda como un Traslado ya confirmado, porque
    //   `verificar-datos.sql` §F2 exige que la sede de un equipo sea el destino
    //   de su último traslado confirmado, y porque el historial tiene que
    //   decir que el equipo se fue de la oficina.
    // - Devolver un equipo que está en Remoto pide a qué sede regresa, y deja
    //   un traslado ABIERTO hacia ella: está viajando hasta que la sede
    //   confirme que llegó. Sin esto quedaría «Disponible» en casa de alguien
    //   que ya no lo tiene, que es un equipo perdido. Lo mismo al recuperar un
    //   préstamo que estaba en Remoto (D57).
    // - Prestar con tenedor lleva el equipo a la sede de esa persona, sea
    //   oficina o Remoto (D57): la sede de un prestado es la de quien lo tiene.
    //   Un préstamo «libre en X», sin tenedor, se queda donde estaba.
    const remota = await sedeRemota(tx);
    const empleadoDestino =
      operacion === 'asignar' && datos.empleado_id
        ? (
            await tx
              .select({ sede_id: empleados.sede_id })
              .from(empleados)
              .where(eq(empleados.id, datos.empleado_id))
          )[0]
        : undefined;
    const vaARemoto =
      remota !== null &&
      empleadoDestino?.sede_id === remota &&
      actual.sede_id !== remota;
    const vuelveDeRemoto =
      remota !== null &&
      (operacion === 'devolver' || operacion === 'recuperar_prestamo') &&
      !datos.en_cadena &&
      actual.sede_id === remota;
    const sedeDelTenedor = tenedor ? await sedeDe(tx, tenedor) : null;
    const sigueAlTenedor = sedeDelTenedor !== null && sedeDelTenedor !== actual.sede_id;

    if (vaARemoto || vuelveDeRemoto || sigueAlTenedor) {
      if (await tieneTrasladoAbierto(tx, equipoId)) {
        throw new FaltaDato(
          'El equipo tiene un traslado en curso. Hay que confirmar su llegada antes de moverlo otra vez.',
        );
      }
    }
    if (vuelveDeRemoto) {
      if (!datos.sede_destino_id) {
        throw new FaltaDato(
          'El equipo estaba en casa de alguien en remoto: hay que decir a qué sede regresa.',
        );
      }
      if (datos.sede_destino_id === remota) {
        throw new FaltaDato('El equipo regresa a una oficina, no a «Remoto».');
      }
    }

    const antes: Antes = {
      estado: actual.estado,
      empleado_id: actual.empleado_id,
      sede_id: actual.sede_id,
    };

    // -----------------------------------------------------------------------
    // 1. La fila de `equipos`, si la operación la cambia
    // -----------------------------------------------------------------------
    //
    // `trasladar` es la única que no la toca (D13): mover un equipo de sede no
    // cambia de quién es, y `sede_id` no se mueve hasta que el traslado se
    // confirma. Hasta entonces el equipo sigue perteneciendo a su sede origen.
    let despues: Antes = antes;

    if (t.hacia !== null) {
      // `empleado_id` va acoplado al estado por el CHECK
      // `equipos_asignado_implica_empleado`, que es una EQUIVALENCIA: ponerlo
      // o quitarlo no es opcional según a qué estado se vaya.
      //
      // `Prestado` es la excepción que abrió la 0012: el tenedor es libre, y
      // `prestar` lo escribe en el mismo UPDATE si se dijo quién es.
      const nuevoEmpleado =
        t.hacia === 'Asignado' ? (datos.empleado_id ?? null) : t.hacia === 'Prestado' ? tenedor : null;

      // `prestado_a` va acoplado a `Prestado` por la CHECK
      // `equipos_prestado_implica_prestatario`, que también es una
      // equivalencia. Se escribe en el mismo UPDATE por el mismo motivo que
      // `empleado_id`: dejarlo puesto al recuperar el préstamo no es un
      // descuido que se arregle luego, es una fila que la base rechaza.
      const nuevoPrestatario = t.hacia === 'Prestado' ? (datos.prestado_a ?? null) : null;

      const [fila] = await tx
        .update(equipos)
        .set({ estado: t.hacia, empleado_id: nuevoEmpleado, prestado_a: nuevoPrestatario })
        .where(eq(equipos.id, equipoId))
        .returning({
          estado: equipos.estado,
          empleado_id: equipos.empleado_id,
          sede_id: equipos.sede_id,
          prestado_a: equipos.prestado_a,
        });

      despues = fila;
    }

    // -----------------------------------------------------------------------
    // 2. El movimiento
    // -----------------------------------------------------------------------
    //
    // Origen y destino se rellenan según lo que la operación mueve de verdad.
    // Un `Traslado` no toca empleados; una `Asignación` no toca sedes.
    const [movimiento] = await tx
      .insert(movimientos)
      .values({
        equipo_id: equipoId,
        tipo: t.movimiento,
        empleado_origen_id: antes.empleado_id,
        // En un `Préstamo`, a quién se le entregó en la otra empresa: el
        // historial tiene que poder contestar «¿quién tenía el BBL-0018?».
        empleado_destino_id:
          t.hacia === 'Asignado' ? (datos.empleado_id ?? null) : t.hacia === 'Prestado' ? tenedor : null,
        sede_origen_id: t.movimiento === 'Traslado' ? antes.sede_id : null,
        sede_destino_id: t.movimiento === 'Traslado' ? (datos.sede_destino_id ?? null) : null,
        usuario_app_id: contexto.usuarioId,
        observaciones: datos.observaciones ?? null,
        transportadora: t.movimiento === 'Traslado' ? (datos.transportadora ?? null) : null,
        guia: t.movimiento === 'Traslado' ? (datos.guia ?? null) : null,
        fecha_estimada: t.movimiento === 'Traslado' ? (datos.fecha_estimada ?? null) : null,
      })
      .returning({ id: movimientos.id, tipo: movimientos.tipo, fecha: movimientos.fecha });

    // 2b. El viaje del remoto, decidido en el paso 0.
    if (vaARemoto && remota) {
      await trasladar(tx, equipoId, actual.sede_id, remota, contexto, {
        confirmado: true,
        observaciones: 'Entregado en la residencia de la persona (trabaja en remoto).',
      });
      despues = { ...despues, sede_id: remota };
    }
    if (vuelveDeRemoto && datos.sede_destino_id) {
      await trasladar(tx, equipoId, actual.sede_id, datos.sede_destino_id, contexto, {
        confirmado: false,
        observaciones: 'Regresa de la residencia de un remoto tras la devolución.',
      });
    }
    if (sigueAlTenedor && sedeDelTenedor) {
      await trasladar(tx, equipoId, actual.sede_id, sedeDelTenedor, contexto, {
        confirmado: true,
        observaciones: 'Prestado: queda en la sede de quien lo tiene.',
      });
      despues = { ...despues, sede_id: sedeDelTenedor };
    }

    // -----------------------------------------------------------------------
    // 3. La auditoría, aquí y no después
    // -----------------------------------------------------------------------
    //
    // Solo los tres campos que la operación puede cambiar. Volcar la fila
    // entera de `equipos` metería `bios_password_cifrado` y
    // `licencia_serial_cifrado` en la tabla que existe para vigilar que no se
    // filtren.
    await repoAuditoria.registrar(
      {
        tabla: 'equipos',
        registro_id: equipoId,
        accion: operacion,
        usuario_app_id: contexto.usuarioId,
        ip: contexto.ip,
        antes,
        despues: { ...despues, movimiento_id: movimiento.id },
      },
      tx,
    );

    // -----------------------------------------------------------------------
    // 4. Los motivos que esta operación acaba de resolver
    // -----------------------------------------------------------------------
    //
    // En la MISMA transacción, y después de que el estado ya haya cambiado: si
    // el UPDATE de arriba no pasa —una CHECK, un equipo no asignable—, no se
    // retira nada, porque no se resolvió nada.
    //
    // Qué se retira lo dice `resuelto_por` en `db/motivos.ts`, no un `if` de
    // aquí. Ver `retirarMotivosResueltos`.
    const motivosRetirados = await retirarMotivosResueltos(equipoId, operacion, contexto, tx);

    return { movimiento, antes, despues, motivos_retirados: motivosRetirados };
  });
}

/**
 * Cuando una persona cambia de sede, sus equipos asignados van con ella: un
 * Traslado confirmado por cada uno, en la transacción que se le pase —la misma
 * que cambia la ficha—. Si alguno está viajando, no se mueve ninguno.
 *
 * Devuelve cuántos movió.
 */
export async function moverEquiposConResponsable(
  tx: Tx,
  empleadoId: string,
  nuevaSede: string | null,
  contexto: { usuarioId: string; ip: string | null },
): Promise<number> {
  if (!nuevaSede) return 0;
  const suyos = await tx
    .select({ id: equipos.id, sede_id: equipos.sede_id, etiqueta: equipos.etiqueta, serial: equipos.serial })
    .from(equipos)
    // D57: los prestados que tiene en la mano también la siguen.
    .where(and(eq(equipos.empleado_id, empleadoId), inArray(equipos.estado, ['Asignado', 'Prestado'])))
    .for('update');
  const aMover = suyos.filter((e) => e.sede_id !== nuevaSede);

  const viajando: string[] = [];
  for (const e of aMover) {
    if (await tieneTrasladoAbierto(tx, e.id)) viajando.push(e.etiqueta ?? e.serial ?? e.id);
  }
  if (viajando.length > 0) throw new EquipoEnTraslado(viajando);

  for (const e of aMover) {
    await trasladar(tx, e.id, e.sede_id, nuevaSede, contexto, {
      confirmado: true,
      observaciones: 'Acompaña a su responsable, que cambió de sede.',
    });
  }
  return aMover.length;
}

/**
 * El historial de un equipo, **con nombres**.
 *
 * Es la pantalla que justifica el proyecto: «¿quién tenía el BBL-0301 en
 * marzo?». Devolver UUIDs obligaría al navegador a resolverlos con seis
 * peticiones más, o —peor— a enseñarlos tal cual, y un historial que responde
 * `a3f9c1e2-…` no responde nada.
 *
 * Cinco LEFT JOIN y no subconsultas: aquí sí hay más de una tabla, así que
 * drizzle califica las columnas solo. Los joins son a favor de índice por PK y
 * el historial de un equipo son unas pocas filas.
 *
 * LEFT y no INNER: los cuatro extremos son NULL-ables por diseño. Un `Alta` no
 * tiene empleado de origen, una `Asignación` no tiene sedes, y un equipo sin
 * sede —hay 9— no tiene nombre que resolver. Con INNER, esas filas
 * desaparecerían del historial sin dejar rastro de que existieron.
 */
export async function historialConNombres(equipoId: string, bd: BD = db) {
  const empOrigen = alias(empleados, 'emp_origen');
  const empDestino = alias(empleados, 'emp_destino');
  const sedeOrigen = alias(sedes, 'sede_origen');
  const sedeDestino = alias(sedes, 'sede_destino');

  return bd
    .select({
      id: movimientos.id,
      tipo: movimientos.tipo,
      fecha: movimientos.fecha,
      observaciones: movimientos.observaciones,

      empleado_origen_id: movimientos.empleado_origen_id,
      empleado_origen: empOrigen.nombre,
      empleado_destino_id: movimientos.empleado_destino_id,
      empleado_destino: empDestino.nombre,

      sede_origen_id: movimientos.sede_origen_id,
      sede_origen: sedeOrigen.nombre,
      sede_destino_id: movimientos.sede_destino_id,
      sede_destino: sedeDestino.nombre,

      usuario_app_id: movimientos.usuario_app_id,
      usuario: usuariosApp.nombre,
      usuario_email: usuariosApp.email,

      fecha_confirmacion: movimientos.fecha_confirmacion,
      transportadora: movimientos.transportadora,
      guia: movimientos.guia,
      fecha_estimada: movimientos.fecha_estimada,
    })
    .from(movimientos)
    .leftJoin(empOrigen, eq(empOrigen.id, movimientos.empleado_origen_id))
    .leftJoin(empDestino, eq(empDestino.id, movimientos.empleado_destino_id))
    .leftJoin(sedeOrigen, eq(sedeOrigen.id, movimientos.sede_origen_id))
    .leftJoin(sedeDestino, eq(sedeDestino.id, movimientos.sede_destino_id))
    .leftJoin(usuariosApp, eq(usuariosApp.id, movimientos.usuario_app_id))
    .where(eq(movimientos.equipo_id, equipoId))
    // Más nuevo primero. `created_at` desempata: dos movimientos de la misma
    // transacción comparten `fecha` al milisegundo, y sin desempate el orden
    // entre ellos lo decide el planificador.
    .orderBy(desc(movimientos.fecha), desc(movimientos.created_at));
}

/**
 * Confirma un traslado: cierra el movimiento y mueve el equipo, **a la vez**.
 *
 * ============================================================================
 * LAS DOS ESCRITURAS SON EL MISMO HECHO. Si solo cuaja una, el equipo está en
 * dos sedes a la vez según a qué tabla se le pregunte:
 *
 *   - `equipos.sede_id` movido y el traslado abierto → la tarjeta de la sede
 *     destino ya lo cuenta, y `SedesView` lo sigue enseñando en tránsito.
 *   - el traslado cerrado y el equipo sin mover → el traslado desaparece de la
 *     lista habiendo dejado el equipo donde estaba, y ya no se puede reabrir:
 *     el trigger append-only lo impide, así que la contradicción es permanente.
 * ============================================================================
 *
 * **Orden de bloqueo: primero `equipos`, después `movimientos`.** Es el mismo
 * que usa `mutar`, y tiene que serlo: si una confirmación bloqueara primero el
 * movimiento y una mutación primero el equipo, dos peticiones simultáneas sobre
 * el mismo equipo se esperarían en cruz. La primera lectura del movimiento va
 * SIN bloqueo y solo sirve para saber qué equipo bloquear; la que decide es la
 * segunda, ya con el equipo en la mano.
 */
export async function confirmarTraslado(
  movimientoId: string,
  contexto: { usuarioId: string; ip: string | null },
  bd: BD = db,
) {
  return bd.transaction(async (tx) => {
    // 1. Solo para saber a qué equipo pertenece. `equipo_id` y `tipo` no pueden
    //    cambiar bajo los pies: la tabla es append-only salvo la confirmación.
    const [cabecera] = await tx
      .select({ equipo_id: movimientos.equipo_id, tipo: movimientos.tipo })
      .from(movimientos)
      .where(eq(movimientos.id, movimientoId));

    if (!cabecera) throw new MovimientoNoEncontrado(movimientoId);
    if (cabecera.tipo !== 'Traslado') throw new NoEsTraslado(cabecera.tipo);

    // 2. El equipo, bloqueado. Nadie lo asigna ni lo da de baja mientras dura.
    const [equipo] = await tx
      .select({ id: equipos.id, sede_id: equipos.sede_id, estado: equipos.estado })
      .from(equipos)
      .where(eq(equipos.id, cabecera.equipo_id))
      .for('update');

    if (!equipo) throw new EquipoNoEncontrado(cabecera.equipo_id);

    // 3. Y ahora sí el movimiento, bloqueado. Entre 1 y 2 pudo confirmarse.
    const [mov] = await tx
      .select({
        id: movimientos.id,
        sede_origen_id: movimientos.sede_origen_id,
        sede_destino_id: movimientos.sede_destino_id,
        fecha_confirmacion: movimientos.fecha_confirmacion,
      })
      .from(movimientos)
      .where(eq(movimientos.id, movimientoId))
      .for('update');

    if (mov.fecha_confirmacion) throw new TrasladoYaConfirmado(movimientoId);
    if (!mov.sede_destino_id) {
      // No debería poder existir: `mutar` exige la sede destino y la FK la
      // valida. Si aparece, mover el equipo a NULL sería inventarse el
      // resultado del traslado.
      throw new FaltaDato('El traslado no dice a qué sede iba: no se puede confirmar.');
    }

    const antes = { sede_id: equipo.sede_id, fecha_confirmacion: null };

    // 4. El equipo se mueve. Solo `sede_id`: quién lo tiene y en qué estado
    //    está no cambian por llegar a destino (D13).
    await tx
      .update(equipos)
      .set({ sede_id: mov.sede_destino_id })
      .where(eq(equipos.id, equipo.id));

    // 5. El movimiento se cierra. `isNull` en el WHERE además del bloqueo: si
    //    por lo que sea otra transacción se coló, aquí no hay fila y sale el
    //    409 en vez de un cierre silencioso sobre algo ya cerrado.
    const [cerrado] = await tx
      .update(movimientos)
      .set({ fecha_confirmacion: sql`now()` })
      .where(and(eq(movimientos.id, movimientoId), isNull(movimientos.fecha_confirmacion)))
      .returning({
        id: movimientos.id,
        tipo: movimientos.tipo,
        fecha: movimientos.fecha,
        fecha_confirmacion: movimientos.fecha_confirmacion,
        sede_origen_id: movimientos.sede_origen_id,
        sede_destino_id: movimientos.sede_destino_id,
      });

    if (!cerrado) throw new TrasladoYaConfirmado(movimientoId);

    // 6. La auditoría, dentro. El `registro_id` es el equipo y no el
    //    movimiento: la pregunta que se le hace a esta tabla es «qué le pasó a
    //    este equipo», y el id del movimiento va en `despues`.
    await repoAuditoria.registrar(
      {
        tabla: 'equipos',
        registro_id: equipo.id,
        accion: 'confirmar_traslado',
        usuario_app_id: contexto.usuarioId,
        ip: contexto.ip,
        antes,
        despues: {
          sede_id: mov.sede_destino_id,
          fecha_confirmacion: cerrado.fecha_confirmacion,
          movimiento_id: cerrado.id,
        },
      },
      tx,
    );

    return { movimiento: cerrado, equipo_id: equipo.id };
  });
}

/**
 * Todos los traslados en curso, con nombres. Es la lista que `SedesView`
 * perdió al sustituir a `LogisticsHubsView` en la etapa 4a.
 *
 * `dias_en_transito` se calcula en Postgres y no en el navegador: el reloj del
 * cliente puede estar en otra zona o desajustado, y «lleva 9 días» es
 * precisamente el número por el que alguien va a llamar a la transportadora.
 */
export async function listarTrasladosAbiertos(bd: BD = db) {
  const sedeOrigen = alias(sedes, 'sede_origen');
  const sedeDestino = alias(sedes, 'sede_destino');

  return bd
    .select({
      id: movimientos.id,
      fecha: movimientos.fecha,
      equipo_id: movimientos.equipo_id,
      etiqueta: equipos.etiqueta,
      marca: equipos.marca,
      modelo: equipos.modelo,
      categoria: equipos.categoria,
      estado: equipos.estado,
      responsable: empleados.nombre,
      sede_origen_id: movimientos.sede_origen_id,
      sede_origen: sedeOrigen.nombre,
      sede_destino_id: movimientos.sede_destino_id,
      sede_destino: sedeDestino.nombre,
      transportadora: movimientos.transportadora,
      guia: movimientos.guia,
      fecha_estimada: movimientos.fecha_estimada,
      observaciones: movimientos.observaciones,
      usuario: usuariosApp.nombre,
      // Tablas calificadas a mano dentro del fragmento crudo, aunque aquí haya
      // JOIN y drizzle fuera a calificar solo: la regla es no depender de eso.
      dias_en_transito: sql<number>`(now()::date - movimientos.fecha::date)::int`,
    })
    .from(movimientos)
    .innerJoin(equipos, eq(equipos.id, movimientos.equipo_id))
    .leftJoin(empleados, eq(empleados.id, equipos.empleado_id))
    .leftJoin(sedeOrigen, eq(sedeOrigen.id, movimientos.sede_origen_id))
    .leftJoin(sedeDestino, eq(sedeDestino.id, movimientos.sede_destino_id))
    .leftJoin(usuariosApp, eq(usuariosApp.id, movimientos.usuario_app_id))
    .where(and(eq(movimientos.tipo, 'Traslado'), isNull(movimientos.fecha_confirmacion)))
    // El más antiguo primero: el que lleva nueve días parado es el que hay que
    // mirar, y en una lista ordenada por lo más nuevo queda el último.
    .orderBy(asc(movimientos.fecha));
}

/** El traslado sin confirmar de un equipo, si lo hay. Como mucho hay uno. */
export async function trasladoAbierto(equipoId: string, bd: BD = db) {
  const [fila] = await bd
    .select({
      id: movimientos.id,
      fecha: movimientos.fecha,
      sede_origen_id: movimientos.sede_origen_id,
      sede_destino_id: movimientos.sede_destino_id,
      transportadora: movimientos.transportadora,
      guia: movimientos.guia,
      fecha_estimada: movimientos.fecha_estimada,
    })
    .from(movimientos)
    .where(
      and(
        eq(movimientos.equipo_id, equipoId),
        eq(movimientos.tipo, 'Traslado'),
        isNull(movimientos.fecha_confirmacion),
      ),
    );
  return fila ?? null;
}
