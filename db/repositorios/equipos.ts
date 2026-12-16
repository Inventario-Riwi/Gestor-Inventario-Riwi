/**
 * Acceso a `equipos`.
 *
 * ============================================================================
 * NUNCA `SELECT *` EN ESTE FICHERO. LAS COLUMNAS SE ENUMERAN SIEMPRE.
 * ============================================================================
 *
 * `equipos` tiene dos columnas que no pueden salir en ningún listado, ni
 * siquiera para un admin: `bios_password_cifrado` y `licencia_serial_cifrado`
 * (§5.2). Solo se leen de una en una, por `GET /api/equipos/:id/bios`, con rol
 * admin y dejando fila en `auditoria`.
 *
 * En Drizzle, `.select()` sin argumentos es literalmente `SELECT *`. Basta con
 * que alguien lo escriba una vez —o añada un endpoint copiando otro— para que
 * los dos campos aparezcan en todas las respuestas de ese endpoint. No haría
 * ruido: el listado seguiría funcionando y nadie mira los campos que no usa.
 *
 * Por eso las consultas de aquí parten de `CAMPOS_PUBLICOS`, que es una lista
 * cerrada, y por eso hay un test que lee este directorio y falla si encuentra
 * un `.select()` sin argumentos. El comentario avisa; el test es lo que impide.
 */

import { and, asc, count, desc, eq, ilike, inArray, isNotNull, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';

import { CATEGORIAS_PRINCIPALES, type Clase } from '../clases-equipo.js';

import { db, type BD, type Ejecutor } from '../cliente.js';
import { descifrar } from '../cifrado.js';
import {
  MOTIVOS_QUE_RESUELVE,
  type CodigoMotivo,
  type OperacionResolutoria,
} from '../motivos.js';
import * as repoAuditoria from './auditoria.js';
import { seguirAlTenedor } from './traslados-internos.js';
import {
  empleados,
  empresaEmpleado,
  equipos,
  equiposMotivosRevision,
  movimientos,
  prestatario,
} from '../esquema.js';

/**
 * Lo que puede salir de la API. Sin los dos campos cifrados: no están
 * comentados ni excluidos después, sencillamente no se piden.
 */
const CAMPOS_PUBLICOS = {
  id: equipos.id,
  categoria: equipos.categoria,
  etiqueta: equipos.etiqueta,
  nombre_equipo: equipos.nombre_equipo,
  marca: equipos.marca,
  modelo: equipos.modelo,
  serial: equipos.serial,
  serial_cargador: equipos.serial_cargador,
  imei: equipos.imei,
  propiedad: equipos.propiedad,
  sistema_operativo: equipos.sistema_operativo,
  licencia_tipo: equipos.licencia_tipo,
  tamano_pantalla: equipos.tamano_pantalla,
  procesador: equipos.procesador,
  disco: equipos.disco,
  ram: equipos.ram,
  estado: equipos.estado,
  condicion: equipos.condicion,
  sede_id: equipos.sede_id,
  empleado_id: equipos.empleado_id,
  empleado_mencionado_id: equipos.empleado_mencionado_id,
  importacion_id: equipos.importacion_id,
  sesion_usuario: equipos.sesion_usuario,
  fecha_compra: equipos.fecha_compra,
  garantia_vence: equipos.garantia_vence,
  costo: equipos.costo,
  notas: equipos.notas,
  // D44 y D48. `asignable` decide qué operaciones ofrece la pantalla, así que
  // tiene que viajar con el equipo; sin ella, `AccionesEquipo` no puede saber
  // qué lista de `por_estado` mirar.
  asignable: equipos.asignable,
  ubicacion_detalle: equipos.ubicacion_detalle,
  // 0024. La parte sabe a qué computador pertenece; CE marca las salas.
  equipo_principal_id: equipos.equipo_principal_id,
  centro_entrenamiento: equipos.centro_entrenamiento,
  mouse_sin_serial: equipos.mouse_sin_serial,
  uso_exclusivo: equipos.uso_exclusivo,
  requiere_revision: equipos.requiere_revision,
  // 5e (D31). Que sea una lista cerrada tiene este precio: una columna nueva no
  // sale por la API hasta que se añade aquí, y el síntoma no dice «falta en la
  // proyección», dice `undefined`. Lo cazó el test de `prestar`, que compara la
  // respuesta con lo que pidió en vez de darla por buena.
  empresa: equipos.empresa,
  prestado_a: equipos.prestado_a,
  created_at: equipos.created_at,
  updated_at: equipos.updated_at,
} as const;

export interface FiltrosEquipos {
  estado?: string;
  sede?: string;
  categoria?: string;
  /**
   * De qué empresa. **Incluye lo que esa empresa tiene prestado**, no solo lo
   * que le pertenece: `empresa = X OR prestado_a = X`.
   *
   * Es lo que D31 compró al meter cada máquina en UNA fila. Con dos filas —una
   * por inventario— este filtro sería un `WHERE empresa = X` trivial, y el
   * precio sería que devolver un préstamo obligara a editar dos registros y que
   * el mismo serial existiera en dos estados a la vez.
   */
  empresa?: string;
  q?: string;
  /**
   * Salas de entrenamiento (D53). Sin decir nada, el listado es el del **staff**:
   * los equipos de sala van aparte en todo el inventario. `true`: solo los de
   * sala; `'todos'`: los dos, para quien necesita elegir entre cualquier equipo
   * (vincular una licencia).
   */
  ce?: boolean | 'todos';
  /** 0028: solo los de ese uso exclusivo. */
  uso?: string;
  /** D54: equipos (portátil, desktop, celular, tablet) o periféricos. */
  clase?: Clase;
  revision?: boolean;
  /** Código de `motivos_revision`. Es para lo que existe la tabla puente. */
  motivo?: string;
  /**
   * Solo lo que se puede entregar a alguien: Disponible o Reservado, y
   * asignable (D44). Lo pide `GET /api/equipos/entregables`.
   */
  entregables?: boolean;
  /** Todas las filas, sin paginar. Solo para `GET /api/equipos/entregables`. */
  sinTope?: boolean;
  pagina?: number;
  porPagina?: number;
}

/**
 * Cuántos equipos ve cada empresa, con las tres claves SIEMPRE.
 *
 * Mismo criterio que `repoEmpleados.conteoPorEmpresa` (D28): `GROUP BY` no
 * devuelve grupos vacíos, y sin rellenarlos la interfaz no distinguiría
 * «ninguno» de «no se pudo contar».
 *
 * Y cuenta con el mismo `OR prestado_a` que el filtro, a propósito: si el
 * número del chip no cuadrara con lo que sale al pulsarlo, el chip sería una
 * cifra decorativa. Por eso los tres números suman más que el total — los nueve
 * prestados se cuentan en las dos empresas, que es justo lo que significan.
 */
export async function conteoPorEmpresa(
  ce: boolean | 'todos' = false,
  bd: BD = db,
): Promise<Record<string, number>> {
  // D53: los chips cuentan lo mismo que la lista que filtran — staff o salas.
  const deSala =
    ce === 'todos' ? sql`true` : ce ? sql`equipos.centro_entrenamiento` : sql`NOT equipos.centro_entrenamiento`;
  const r = await bd.execute<{ empresa: string; n: number }>(
    sql`SELECT x.empresa, count(*)::int AS n
          FROM (
            SELECT equipos.id, equipos.empresa::text AS empresa FROM equipos
             WHERE ${deSala}
            UNION ALL
            SELECT equipos.id, equipos.prestado_a::text FROM equipos
             WHERE equipos.prestado_a IS NOT NULL AND ${deSala}
          ) x
         GROUP BY x.empresa`,
  );
  // Las cuatro de `empresa` SIEMPRE, aunque valgan cero (D28). ISF no: no es una
  // de nuestras empresas, solo existe mientras tenga algo prestado, y un chip
  // «ISF 0» permanente sería una categoría inventada.
  const base: Record<string, number> = {
    RIWI: 0,
    'BBL Labs': 0,
    'Emerald Fire': 0,
    'Sin clasificar': 0,
  };
  for (const fila of r.rows) {
    const n = Number(fila.n);
    if (fila.empresa in base || n > 0) base[fila.empresa] = n;
  }
  return base;
}

/**
 * D54. Cuántos equipos y cuántos periféricos hay, para el selector de
 * Inventario. Con la misma regla de salas que la lista (D53): sin `ce`, staff.
 * Los dos números siempre vienen, aunque uno sea cero.
 */
export async function conteoPorClase(
  ce: boolean | 'todos' = false,
  bd: BD = db,
): Promise<Record<Clase, number>> {
  const condiciones: SQL[] = [];
  if (ce !== 'todos') condiciones.push(eq(equipos.centro_entrenamiento, ce));
  const principal = inArray(equipos.categoria, [...CATEGORIAS_PRINCIPALES]);
  const [fila] = await bd
    .select({
      equipo: sql<number>`count(*) FILTER (WHERE ${principal})::int`,
      periferico: sql<number>`count(*) FILTER (WHERE NOT ${principal})::int`,
    })
    .from(equipos)
    .where(condiciones.length ? and(...condiciones) : undefined);
  return { equipo: Number(fila?.equipo ?? 0), periferico: Number(fila?.periferico ?? 0) };
}

/**
 * Quién hace la escritura y desde dónde. **Obligatorio en todo lo que escribe.**
 *
 * La misma forma que usa `repoMovimientos.mutar`, y a propósito: el §5 exige
 * que toda escritura sobre `equipos` deje fila en `auditoria`, y la manera de
 * que eso no dependa de acordarse es que ninguna función que escriba pueda
 * llamarse sin saber quién la llama.
 *
 * Se añadió tarde, y así se vio: `cerrarMotivo` y `fijarTenedor` llevaban una
 * etapa entera cambiando `requiere_revision` y `empleado_id` sin dejar rastro.
 * Salió a la luz al preguntarle a `auditoria` quién había desmarcado dos filas
 * del corpus y encontrarla **vacía** — que es el fallo funcionando: la tabla no
 * tenía nada que decir porque nadie escribía en ella.
 */
export interface ContextoEscritura {
  usuarioId: string;
  ip: string | null;
}

/** El equipo no tiene ese motivo puesto. */
export class MotivoNoPuesto extends Error {}
/** Fijar quién lo tiene solo aplica a un equipo prestado. */
export class NoEstaPrestado extends Error {
  constructor(readonly estado_actual: string) {
    super(estado_actual);
  }
}

/** La persona elegida no puede tener ese equipo prestado. El texto se muestra tal cual. */
export class TenedorNoValido extends Error {}

/**
 * Quién puede tener en la mano un equipo prestado a `prestadoA`.
 *
 * Una persona **activa** de la empresa que lo recibe. También vale alguien en
 * `Sin clasificar` (D28): es una revisión pendiente, no otra empresa, y
 * cerrarles la puerta dejaría sin poder registrar el préstamo a los que nadie
 * ha clasificado todavía. Lo que no vale es alguien de **otra** empresa
 * conocida: si es de la dueña, no es un préstamo, es una asignación.
 *
 * Lo usan `prestar` y `fijarTenedor`: las dos puertas por donde entra un
 * tenedor, con la misma regla escrita una vez.
 */
export async function validarTenedor(
  tx: Ejecutor,
  empleadoId: string,
  prestadoA: string | null,
): Promise<void> {
  const [p] = await tx
    .select({ nombre: empleados.nombre, empresa: empleados.empresa, activo: empleados.activo })
    .from(empleados)
    .where(eq(empleados.id, empleadoId));
  if (!p) throw new TenedorNoValido('Esa persona no existe.');
  if (!p.activo) throw new TenedorNoValido(`${p.nombre} está inactivo: no puede tener un equipo.`);
  if (p.empresa !== 'Sin clasificar' && p.empresa !== prestadoA) {
    throw new TenedorNoValido(
      `${p.nombre} es de ${p.empresa} y el equipo está prestado a ${prestadoA ?? 'nadie'}. ` +
        'Quien lo tiene tiene que ser de la empresa que lo recibe.',
    );
  }
}

/**
 * Cierra un motivo de revisión: alguien lo miró y lo resolvió.
 *
 * Y **baja la marca cuando era el último**, en la misma transacción. Las dos
 * cosas son el mismo hecho —lo dice el CONSTRAINT TRIGGER deferido de la
 * 0006— y separarlas dejaría un equipo con `requiere_revision = true` y cero
 * motivos, que es una fila atrapada en la bandeja sin nada escrito que
 * resolver.
 *
 * Bajar la marca reactiva los índices únicos parciales de `serial` y
 * `etiqueta`: si el duplicado que motivó la marca sigue ahí, Postgres rechaza
 * el UPDATE. Es deliberado y es de la etapa 2 — la limpieza no se puede cerrar
 * en falso.
 */
export async function cerrarMotivo(
  id: string,
  codigo: string,
  contexto: ContextoEscritura,
  bd: Ejecutor = db,
) {
  return bd.transaction(async (tx) => {
    const borradas = await tx
      .delete(equiposMotivosRevision)
      .where(
        and(
          eq(equiposMotivosRevision.equipo_id, id),
          eq(equiposMotivosRevision.motivo_codigo, codigo),
        ),
      )
      .returning({ codigo: equiposMotivosRevision.motivo_codigo });
    if (borradas.length === 0) throw new MotivoNoPuesto(codigo);

    const quedan = await tx
      .select({ codigo: equiposMotivosRevision.motivo_codigo })
      .from(equiposMotivosRevision)
      .where(eq(equiposMotivosRevision.equipo_id, id));

    if (quedan.length === 0) {
      await tx.update(equipos).set({ requiere_revision: false }).where(eq(equipos.id, id));
    }

    const [fila] = await tx.select(CAMPOS_PUBLICOS).from(equipos).where(eq(equipos.id, id));
    if (!fila) return null;

    // En la misma transacción que la escritura, como en `mutar`. Dejarlo para
    // después abriría una ventana en la que el motivo está cerrado y su rastro
    // no existe.
    await repoAuditoria.registrar(
      {
        tabla: 'equipos',
        registro_id: id,
        accion: 'cerrar_motivo',
        usuario_app_id: contexto.usuarioId,
        ip: contexto.ip,
        antes: { motivo: codigo, requiere_revision: true },
        despues: { motivos_restantes: quedan.map((m) => m.codigo), requiere_revision: fila.requiere_revision },
      },
      tx,
    );

    return { ...fila, motivos_revision: quedan.map((m) => m.codigo) };
  });
}

/** Lo que le pasó a una fila dentro de un cierre en bloque. */
export interface ResultadoEnBloque {
  equipo_id: string;
  etiqueta: string | null;
  serial: string | null;
  /** `null` si se cerró; el motivo del rechazo si no. */
  problema: string | null;
}

/**
 * Cierra un motivo en TODAS las filas que lo tengan, de una vez.
 *
 * ============================================================================
 * LA BANDEJA SE ATACA POR BLOQUES, ASÍ QUE TIENE QUE PODER ACTUAR POR BLOQUES.
 * ============================================================================
 *
 * `ResolverMotivos` ya cerraba motivos, pero de uno en uno y desde el panel de
 * un equipo: para los 37 de `LICENCIA_OK` eran 37 aperturas y 37 clics, y una
 * bandeja que cuesta 37 clics por bloque no se vacía — se abandona, que es
 * exactamente lo que hacía cuando solo se leía. El listado ya se filtra por
 * motivo; esto es la otra mitad.
 *
 * **Fila a fila, cada una en su SAVEPOINT.** Cerrar el último motivo de una fila
 * baja `requiere_revision`, y eso reactiva los índices únicos parciales de
 * `serial` y `etiqueta` sobre ella (etapa 2): si el duplicado que la marcó sigue
 * ahí, Postgres rechaza ESA. Con una sola transacción envolvente, la primera que
 * choca se llevaría las otras treinta y seis por delante y el informe diría
 * «falló» sin decir cuál. Con savepoints, cada rechazo se queda en su fila y el
 * resto entra.
 *
 * La `nota` no es decoración. Un `NULL` sin más y un `NULL` con constancia de
 * que alguien lo revisó se leen igual dentro de un año, y no son lo mismo: el
 * primero es «nadie miró esto» y el segundo es «se miró y el dato no se sabe».
 * Es el mismo problema que la tabla de auditoría vacía.
 */
/**
 * Retira los motivos de revisión que una operación acaba de resolver.
 *
 * ---
 *
 * QUÉ ARREGLA
 *
 * Asignar un equipo ponía el responsable y dejaba `ASIGNADO_SIN_RESPONSABLE`
 * puesto. El 0468 quedó `Asignado`, con responsable, y con la marca de que no
 * tenía ninguno: `verificar-datos.sql` en rojo por una fila que estropeó la
 * propia aplicación, no el importador. `movimientos` lo atribuía a una
 * `Asignación` hecha desde la interfaz.
 *
 * QUÉ MOTIVOS RETIRA
 *
 * Los que diga `MOTIVOS_QUE_RESUELVE`, que se deriva del campo `resuelto_por`
 * de `db/motivos.ts`. **Aquí no hay ningún `if` por código de motivo**: si
 * mañana una operación resuelve un motivo nuevo, se añade el campo a la tabla y
 * esta función ya lo hace, el caso del verificador ya lo comprueba y la fila de
 * auditoría ya lo cuenta.
 *
 * SIN TRANSACCIÓN PROPIA
 *
 * Recibe el `tx` de quien llama y lo usa tal cual. Abrir una transacción aquí
 * dejaría que el retiro del motivo se confirmara mientras la operación que lo
 * resolvió se deshace: un equipo sin la marca y sin el responsable que la
 * quitaba. Es la regla 5 del proyecto aplicada a esto — el estado y su rastro
 * van juntos o no van.
 *
 * SOBRE BAJAR `requiere_revision`
 *
 * Bajarla reactiva los índices únicos parciales de `serial` y `etiqueta`
 * (etapa 2), así que el UPDATE puede ser rechazado si el duplicado que motivó la
 * marca sigue ahí. Por este camino no puede pasar: un equipo con serial
 * repetido lleva `SERIAL_DUPLICADO`, que ninguna operación de estado resuelve,
 * así que le quedan motivos y la marca no baja. Si algún día bajara y Postgres
 * rechazara el UPDATE, la operación entera se deshace — que es lo correcto:
 * cerrar la limpieza en falso es justo lo que la etapa 2 no permite.
 *
 * @returns los códigos que retiró de verdad. Vacío si no había ninguno.
 */
export async function retirarMotivosResueltos(
  equipoId: string,
  operacion: string,
  contexto: ContextoEscritura,
  tx: Ejecutor,
): Promise<readonly CodigoMotivo[]> {
  const candidatos = MOTIVOS_QUE_RESUELVE[operacion as OperacionResolutoria];
  // La mayoría de las once operaciones no resuelven ninguno: se sale sin tocar
  // la base, para no meter dos consultas en cada traslado y cada baja.
  if (!candidatos || candidatos.length === 0) return [];

  const retirados = await tx
    .delete(equiposMotivosRevision)
    .where(
      and(
        eq(equiposMotivosRevision.equipo_id, equipoId),
        inArray(equiposMotivosRevision.motivo_codigo, candidatos as unknown as string[]),
      ),
    )
    .returning({ codigo: equiposMotivosRevision.motivo_codigo });

  // El equipo no estaba marcado con ninguno de ellos, que es el caso normal.
  // Sin fila de auditoría: registrar «no pasó nada» llenaría la tabla que existe
  // para poder distinguir lo que sí pasó.
  if (retirados.length === 0) return [];

  const quedan = await tx
    .select({ codigo: equiposMotivosRevision.motivo_codigo })
    .from(equiposMotivosRevision)
    .where(eq(equiposMotivosRevision.equipo_id, equipoId));

  // Lo mismo que hace `cerrarMotivo`, y por lo mismo: el CONSTRAINT TRIGGER
  // deferido de la 0006 exige que la marca y la existencia de motivos digan lo
  // mismo. Un equipo con `requiere_revision = true` y cero motivos es una fila
  // atrapada en la bandeja sin nada escrito que resolver.
  if (quedan.length === 0) {
    await tx.update(equipos).set({ requiere_revision: false }).where(eq(equipos.id, equipoId));
  }

  // Su propia fila, y no un campo dentro de la de la operación: quien audite
  // «¿por qué este equipo dejó de estar marcado?» busca por el motivo, no por
  // la operación que resultó ser la que lo quitó.
  await repoAuditoria.registrar(
    {
      tabla: 'equipos',
      registro_id: equipoId,
      accion: 'retirar_motivos_resueltos',
      usuario_app_id: contexto.usuarioId,
      ip: contexto.ip,
      antes: { motivos: retirados.map((m) => m.codigo), requiere_revision: true },
      despues: {
        por_operacion: operacion,
        motivos_restantes: quedan.map((m) => m.codigo),
        requiere_revision: quedan.length > 0,
      },
    },
    tx,
  );

  return retirados.map((m) => m.codigo as CodigoMotivo);
}

export async function cerrarMotivoEnBloque(
  codigo: string,
  nota: string | null,
  contexto: ContextoEscritura,
  bd: BD = db,
): Promise<ResultadoEnBloque[]> {
  // Fuera de la transacción: solo lee, y sostener el bloqueo de 300 filas
  // mientras se decide qué hacer no aporta nada.
  const afectados = await bd
    .select({
      id: equipos.id,
      etiqueta: equipos.etiqueta,
      serial: equipos.serial,
    })
    .from(equipos)
    .innerJoin(equiposMotivosRevision, eq(equiposMotivosRevision.equipo_id, equipos.id))
    .where(eq(equiposMotivosRevision.motivo_codigo, codigo))
    .orderBy(equipos.etiqueta);

  const salida: ResultadoEnBloque[] = [];

  for (const eq_ of afectados) {
    const base = { equipo_id: eq_.id, etiqueta: eq_.etiqueta, serial: eq_.serial };
    try {
      await bd.transaction(async (tx) => {
        // La nota primero: si el cierre falla, tampoco queda la nota diciendo
        // que se revisó algo que sigue marcado.
        if (nota) {
          const [previo] = await tx
            .select({ notas: equipos.notas })
            .from(equipos)
            .where(eq(equipos.id, eq_.id));

          await tx
            .update(equipos)
            .set({
              // Se ACUMULA, no se sustituye: las notas del importador dicen de
              // dónde salió la fila, y perderlas para dejar constancia de una
              // revisión sería cambiar un dato por otro.
              //
              // `equipos.notas` va calificado A MANO y no interpolado: la
              // interpolación de columnas dentro de `sql` ya ha fallado tres
              // veces en este proyecto, y la última devolvía ceros plausibles
              // sin error. El SQL emitido se comprobó con `.toSQL()`.
              notas: sql`concat_ws(E'\n', nullif(equipos.notas, ''), ${nota}::text)`,
            })
            .where(eq(equipos.id, eq_.id));

          // Su propia fila, con acción propia: `cerrar_motivo` cuenta que el
          // motivo se fue, y esto cuenta que la nota entró. Son dos cambios
          // distintos sobre la misma fila y el rastro tiene que poder
          // distinguirlos — si no, dentro de un año la constancia aparece en
          // `notas` sin nada que diga quién la escribió.
          await repoAuditoria.registrar(
            {
              tabla: 'equipos',
              registro_id: eq_.id,
              accion: 'anotar_revision',
              usuario_app_id: contexto.usuarioId,
              ip: contexto.ip,
              antes: { notas: previo?.notas ?? null },
              despues: { nota_anadida: nota, motivo: codigo },
            },
            tx,
          );
        }
        await cerrarMotivo(eq_.id, codigo, contexto, tx);
      });
      salida.push({ ...base, problema: null });
    } catch (e) {
      // El rechazo de ESTA fila, con su texto. Es lo que permite atacar el
      // resto del bloque y volver sobre las que necesitan una decisión.
      salida.push({
        ...base,
        problema: e instanceof Error ? (e.message.split('\n')[0] ?? 'error') : 'error',
      });
    }
  }

  return salida;
}

/**
 * Fija quién tiene en la mano un equipo PRESTADO.
 *
 * Es la única grieta que D19 no cubría, y la abrió la 0012 al relajar la
 * equivalencia: `Prestado` es el único estado donde `empleado_id` es libre, y
 * ninguna de las diez operaciones lo escribe —`prestar` mueve el estado y deja
 * el tenedor a NULL—. Sin esto, el `RESPONSABLE_EN_CONFLICTO` de `F5X8494`
 * sería visible y no resoluble: los dos nombres en una nota y ninguna forma de
 * elegir.
 *
 * No es una edición de estado —el equipo sigue prestado a la misma empresa— así
 * que no abre la puerta que D19 cerró: fuera de `Prestado` lanza, y el 409 dice
 * qué operación toca.
 */
export async function fijarTenedor(
  id: string,
  empleadoId: string | null,
  contexto: ContextoEscritura,
  bd: BD = db,
) {
  return bd.transaction(async (tx) => {
    const [actual] = await tx
      .select({
        estado: equipos.estado,
        empleado_id: equipos.empleado_id,
        prestado_a: equipos.prestado_a,
        sede_id: equipos.sede_id,
        etiqueta: equipos.etiqueta,
        serial: equipos.serial,
      })
      .from(equipos)
      .where(eq(equipos.id, id))
      .for('update');
    if (!actual) return null;
    if (actual.estado !== 'Prestado') throw new NoEstaPrestado(actual.estado);
    if (empleadoId) await validarTenedor(tx, empleadoId, actual.prestado_a);

    await tx.update(equipos).set({ empleado_id: empleadoId }).where(eq(equipos.id, id));
    // D59. Poner el préstamo en manos de otra persona es entregárselo: queda
    // en el historial como un `Préstamo` a ella, igual que al prestar con
    // tenedor. Sin este movimiento la persona tenía el equipo en su ficha y el
    // acta de entrega no encontraba nada que documentar. Quitar el tenedor
    // («libre en X») no entrega nada a nadie, y repetir el mismo tampoco.
    if (empleadoId && empleadoId !== actual.empleado_id) {
      await tx.insert(movimientos).values({
        equipo_id: id,
        tipo: 'Préstamo',
        empleado_origen_id: actual.empleado_id,
        empleado_destino_id: empleadoId,
        usuario_app_id: contexto.usuarioId,
        observaciones: 'Cambio de quién lo tiene en la empresa que lo recibió',
      });
    }
    // D57: el equipo prestado está en la sede de quien lo tiene. Quitar el
    // tenedor («libre en X») no lo mueve: no hay persona que diga dónde está.
    if (empleadoId) {
      await seguirAlTenedor(
        tx,
        { id, sede_id: actual.sede_id, nombre: actual.etiqueta ?? actual.serial ?? 'El equipo' },
        empleadoId,
        contexto,
      );
    }
    const [fila] = await tx.select(CAMPOS_PUBLICOS).from(equipos).where(eq(equipos.id, id));
    if (!fila) return null;
    const motivos = await tx
      .select({ codigo: equiposMotivosRevision.motivo_codigo })
      .from(equiposMotivosRevision)
      .where(eq(equiposMotivosRevision.equipo_id, id));

    await repoAuditoria.registrar(
      {
        tabla: 'equipos',
        registro_id: id,
        accion: 'fijar_tenedor',
        usuario_app_id: contexto.usuarioId,
        ip: contexto.ip,
        antes: { empleado_id: actual.empleado_id },
        despues: { empleado_id: empleadoId },
      },
      tx,
    );

    return { ...fila, motivos_revision: motivos.map((m) => m.codigo) };
  });
}

export async function listar(f: FiltrosEquipos = {}, bd: BD = db) {
  const condiciones: SQL[] = [];
  if (f.estado) condiciones.push(eq(equipos.estado, f.estado as never));
  if (f.sede) condiciones.push(eq(equipos.sede_id, f.sede));
  if (f.categoria) condiciones.push(eq(equipos.categoria, f.categoria as never));
  if (f.empresa) {
    // Los dos enums NO tienen los mismos valores, y por eso cada comparación se
    // añade solo si su enum conoce el valor: `Sin clasificar` es una empresa
    // pero no un prestatario, e `ISF` es un prestatario pero no una empresa.
    // Comparar a ciegas revienta con «invalid input value for enum prestatario»
    // en cuanto alguien filtra por «Sin clasificar» — y el 500 llega desde
    // Postgres, no desde la validación, que es el peor sitio para enterarse.
    //
    // La pregunta se le hace al propio enum y no a una lista escrita aquí: dos
    // listas de valores son dos tablas del mismo hecho.
    const partes: SQL[] = [];
    if ((empresaEmpleado.enumValues as readonly string[]).includes(f.empresa)) {
      partes.push(eq(equipos.empresa, f.empresa as never));
    }
    if ((prestatario.enumValues as readonly string[]).includes(f.empresa)) {
      partes.push(eq(equipos.prestado_a, f.empresa as never));
    }
    // Helpers tipados y no un fragmento crudo: `or(eq(), eq())` se recalifica
    // solo, que es lo que la regla de CLAUDE.md sobre interpolar en `sql` pide.
    const suyos = partes.length > 1 ? or(...partes) : partes[0];
    if (suyos) condiciones.push(suyos);
  }
  if (f.revision !== undefined) condiciones.push(eq(equipos.requiere_revision, f.revision));
  // D53: sin `ce`, solo staff. Las salas no se mezclan con el resto.
  if (f.ce !== 'todos') condiciones.push(eq(equipos.centro_entrenamiento, f.ce ?? false));
  if (f.uso) condiciones.push(eq(equipos.uso_exclusivo, f.uso as never));
  // D54. La lista sale de `db/clases-equipo.ts`, la misma que usa la pantalla.
  if (f.clase === 'equipo') condiciones.push(inArray(equipos.categoria, [...CATEGORIAS_PRINCIPALES]));
  if (f.clase === 'periferico') condiciones.push(notInArray(equipos.categoria, [...CATEGORIAS_PRINCIPALES]));
  if (f.entregables) {
    condiciones.push(inArray(equipos.estado, ['Disponible', 'Reservado']));
    condiciones.push(eq(equipos.asignable, true));
    // 0028. Préstamo interno y Eventos son del pool: no se entregan a nadie.
    condiciones.push(isNull(equipos.uso_exclusivo));
  }
  if (f.motivo) {
    // EXISTS y no JOIN: un equipo con tres motivos aparecería tres veces, y el
    // total de la paginación contaría filas en vez de equipos.
    //
    // `equipos.id` escrito y calificado a mano: interpolado, drizzle lo emite
    // como `"id"` a secas. Aquí funcionaba de milagro —la tabla puente no
    // tiene columna `id`, así que resolvía hacia fuera— pero es suerte, no
    // diseño. La misma forma sobre `empleados` devolvía 0 para todos.
    condiciones.push(
      sql`EXISTS (SELECT 1 FROM equipos_motivos_revision m
                   WHERE m.equipo_id = equipos.id AND m.motivo_codigo = ${f.motivo})`,
    );
  }
  if (f.q) {
    const patron = `%${f.q}%`;
    const busqueda = or(
      ilike(equipos.etiqueta, patron),
      ilike(equipos.serial, patron),
      ilike(equipos.nombre_equipo, patron),
      ilike(equipos.marca, patron),
      ilike(equipos.modelo, patron),
      // Por la sala: «P3 OCCI» encuentra los puestos de esa sala (D48, 0024).
      ilike(equipos.ubicacion_detalle, patron),
      // Por la persona que lo tiene: el buscador lo promete («…o persona»).
      // EXISTS y no JOIN, como el filtro de motivo, y con las tablas
      // calificadas a mano: drizzle no ve el ámbito de esta subconsulta.
      sql`EXISTS (SELECT 1 FROM empleados e
                   WHERE e.id = equipos.empleado_id AND e.nombre ILIKE ${patron})`,
    );
    if (busqueda) condiciones.push(busqueda);
  }
  const donde = condiciones.length ? and(...condiciones) : undefined;

  const porPagina = Math.min(Math.max(f.porPagina ?? 50, 1), 200);
  const pagina = Math.max(f.pagina ?? 1, 1);

  const consulta = bd
    .select(CAMPOS_PUBLICOS)
    .from(equipos)
    .where(donde)
    .orderBy(equipos.etiqueta, equipos.id);
  const filas = f.sinTope
    ? await consulta
    : await consulta.limit(porPagina).offset((pagina - 1) * porPagina);

  const [{ total }] = await bd
    .select({ total: sql<number>`count(*)::int` })
    .from(equipos)
    .where(donde);

  // Los motivos, en una segunda consulta y no con un JOIN, por lo mismo que
  // arriba: el JOIN multiplicaría las filas de los equipos con varios motivos.
  const ids = filas.map((f) => f.id);
  const porEquipo = new Map<string, string[]>();
  if (ids.length > 0) {
    const motivos = await bd
      .select({
        equipo_id: equiposMotivosRevision.equipo_id,
        codigo: equiposMotivosRevision.motivo_codigo,
      })
      .from(equiposMotivosRevision)
      .where(inArray(equiposMotivosRevision.equipo_id, ids));
    for (const m of motivos) {
      const lista = porEquipo.get(m.equipo_id) ?? [];
      lista.push(m.codigo);
      porEquipo.set(m.equipo_id, lista);
    }
  }

  // El nombre de quien tiene cada equipo, para la columna «Responsable». Una
  // consulta aparte por los ids de la página, igual que los motivos: un JOIN
  // en la consulta principal la haría depender de que drizzle recalifique bien.
  const idsEmpleado = [...new Set(filas.map((f) => f.empleado_id).filter((x): x is string => !!x))];
  const nombrePorId = new Map<string, string>();
  const residenciaPorId = await residencias(idsEmpleado, bd);
  if (idsEmpleado.length > 0) {
    const personas = await bd
      .select({ id: empleados.id, nombre: empleados.nombre })
      .from(empleados)
      .where(inArray(empleados.id, idsEmpleado));
    for (const p of personas) nombrePorId.set(p.id, p.nombre);
  }

  return {
    filas: filas.map((f) => ({
      ...f,
      motivos_revision: porEquipo.get(f.id) ?? [],
      responsable_nombre: f.empleado_id ? (nombrePorId.get(f.empleado_id) ?? null) : null,
      responsable_residencia: f.empleado_id ? (residenciaPorId.get(f.empleado_id) ?? null) : null,
    })),
    total,
    pagina,
    porPagina,
  };
}

/** Lo justo para enseñar un equipo como enlace dentro de otro. */
const RESUMEN_CONJUNTO = {
  id: equipos.id,
  etiqueta: equipos.etiqueta,
  categoria: equipos.categoria,
  marca: equipos.marca,
  modelo: equipos.modelo,
  nombre_equipo: equipos.nombre_equipo,
} as const;

/**
 * El conjunto de un equipo (0024): a qué computador pertenece, si es una
 * parte, y qué partes tiene, si es un computador. Informativo: mover uno no
 * mueve a los otros.
 */
export async function conjunto(id: string, bd: BD = db) {
  const [fila] = await bd
    .select({ principal: equipos.equipo_principal_id })
    .from(equipos)
    .where(eq(equipos.id, id));
  if (!fila) return null;
  const principal = fila.principal
    ? ((await bd.select(RESUMEN_CONJUNTO).from(equipos).where(eq(equipos.id, fila.principal)))[0] ??
      null)
    : null;
  const partes = await bd
    .select(RESUMEN_CONJUNTO)
    .from(equipos)
    .where(eq(equipos.equipo_principal_id, id))
    .orderBy(equipos.categoria, equipos.etiqueta);
  return { principal, partes };
}

/**
 * Los agregados del dashboard y del contador del sidebar.
 *
 * Se agrupa **en Postgres**. La alternativa era pedir el listado entero y
 * contar en el navegador, que es lo que hacía `mockData`, y tiene dos
 * problemas: se rompe en cuanto la paginación recorta —el número saldría de
 * las 200 filas traídas, no de las que hay— y sobre todo deja de ser
 * comprobable. Un `GROUP BY` se contrasta con el mismo `GROUP BY` en psql; un
 * `Array.filter` sobre una página solo se puede contrastar contra sí mismo.
 *
 * Helpers tipados (`count`, `groupBy`) y no ``sql`` `` crudo: aquí no hay
 * subconsulta correlacionada que pueda resolver contra la tabla equivocada,
 * porque no hay cadena que abra un ámbito que drizzle no vea.
 *
 * Un estado sin ninguna fila **no sale** en `por_estado`: `GROUP BY` no
 * inventa grupos vacíos. Quien lo pinte debe tratar la ausencia como cero, no
 * suponer que están los seis.
 */
/**
 * El resumen del dashboard. D53: `por_estado`, `por_categoria` y `total` son
 * del **staff**; las salas de entrenamiento van en `salas`, aparte. Sumadas,
 * las dos partes dan la tabla entera — ningún equipo se queda fuera de las dos.
 */
export async function resumen(bd: BD = db) {
  const staff = eq(equipos.centro_entrenamiento, false);
  const sala = eq(equipos.centro_entrenamiento, true);
  const [porEstado, porCategoria, totales, enTransito, salasEstado, salasCategoria] = await Promise.all([
    bd
      .select({ estado: equipos.estado, equipos: count() })
      .from(equipos)
      .where(staff)
      .groupBy(equipos.estado)
      .orderBy(asc(equipos.estado)),
    bd
      .select({ categoria: equipos.categoria, equipos: count() })
      .from(equipos)
      .where(staff)
      .groupBy(equipos.categoria)
      .orderBy(asc(equipos.categoria)),
    bd.select({ total: count() }).from(equipos).where(staff),
    // «En tránsito» ya no es un estado (D13): son los equipos con un traslado
    // abierto. Va aparte de `por_estado` a propósito — sumarlo ahí haría que
    // los grupos no cuadraran con el total, porque un equipo que viaja SIGUE
    // estando Asignado o Disponible. Son dos hechos distintos, no dos valores
    // del mismo campo.
    bd
      .select({ n: count() })
      .from(movimientos)
      .where(and(eq(movimientos.tipo, 'Traslado'), isNull(movimientos.fecha_confirmacion))),
    bd
      .select({ estado: equipos.estado, equipos: count() })
      .from(equipos)
      .where(sala)
      .groupBy(equipos.estado)
      .orderBy(asc(equipos.estado)),
    bd
      .select({ categoria: equipos.categoria, equipos: count() })
      .from(equipos)
      .where(sala)
      .groupBy(equipos.categoria)
      .orderBy(asc(equipos.categoria)),
  ]);

  // El resto del dashboard (D55), todo del staff como lo de arriba. SQL crudo
  // con cada tabla calificada a mano: hay JOIN y subconsultas (CLAUDE.md).
  const [porEmpresa, porSede, clases, porRevisar, disponibles, recientes] = await Promise.all([
    bd.execute<{ empresa: string; estado: string; n: number }>(sql`
      SELECT equipos.empresa::text AS empresa, equipos.estado::text AS estado, count(*)::int AS n
        FROM equipos WHERE NOT equipos.centro_entrenamiento
       GROUP BY equipos.empresa, equipos.estado`),
    bd.execute<{ sede: string | null; asignados: number; disponibles: number; total: number }>(sql`
      SELECT sedes.nombre AS sede,
             count(*) FILTER (WHERE equipos.estado::text = 'Asignado')::int AS asignados,
             count(*) FILTER (WHERE equipos.estado::text = 'Disponible')::int AS disponibles,
             count(*)::int AS total
        FROM equipos LEFT JOIN sedes ON sedes.id = equipos.sede_id
       WHERE NOT equipos.centro_entrenamiento
       GROUP BY sedes.nombre
       ORDER BY count(*) DESC`),
    conteoPorClase(false, bd),
    bd.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM equipos
       WHERE NOT equipos.centro_entrenamiento AND equipos.requiere_revision`),
    bd.execute<{ categoria: string; n: number }>(sql`
      SELECT equipos.categoria::text AS categoria, count(*)::int AS n
        FROM equipos
       WHERE NOT equipos.centro_entrenamiento AND equipos.estado::text = 'Disponible'
       GROUP BY equipos.categoria
       ORDER BY count(*) DESC`),
    bd.execute<{
      id: string;
      tipo: string;
      fecha: string;
      equipo_id: string;
      etiqueta: string | null;
      categoria: string;
      marca: string | null;
      modelo: string | null;
      quien: string | null;
      para: string | null;
    }>(sql`
      SELECT movimientos.id, movimientos.tipo::text AS tipo, movimientos.fecha,
             equipos.id AS equipo_id, equipos.etiqueta, equipos.categoria::text AS categoria,
             equipos.marca, equipos.modelo,
             usuarios_app.nombre AS quien, empleados.nombre AS para
        FROM movimientos
        JOIN equipos ON equipos.id = movimientos.equipo_id
        LEFT JOIN usuarios_app ON usuarios_app.id = movimientos.usuario_app_id
        LEFT JOIN empleados ON empleados.id = movimientos.empleado_destino_id
       WHERE NOT equipos.centro_entrenamiento
       ORDER BY movimientos.fecha DESC, movimientos.created_at DESC
       LIMIT 8`),
  ]);

  return {
    por_estado: porEstado,
    por_categoria: porCategoria,
    total: totales[0]?.total ?? 0,
    traslados_abiertos: enTransito[0]?.n ?? 0,
    salas: {
      por_estado: salasEstado,
      por_categoria: salasCategoria,
      total: salasEstado.reduce((a, e) => a + Number(e.equipos), 0),
    },
    por_empresa: porEmpresa.rows.map((f) => ({ ...f, n: Number(f.n) })),
    por_sede: porSede.rows.map((f) => ({
      sede: f.sede,
      asignados: Number(f.asignados),
      disponibles: Number(f.disponibles),
      total: Number(f.total),
    })),
    clases,
    por_revisar: Number(porRevisar.rows[0]?.n ?? 0),
    disponibles_por_categoria: disponibles.rows.map((f) => ({ categoria: f.categoria, n: Number(f.n) })),
    recientes: recientes.rows,
  };
}

/** Cuántos equipos hay por cada código. Alimenta la bandeja de revisión. */
export async function conteoPorMotivo(bd: BD = db) {
  return bd
    .select({
      codigo: equiposMotivosRevision.motivo_codigo,
      equipos: sql<number>`count(*)::int`,
    })
    .from(equiposMotivosRevision)
    .groupBy(equiposMotivosRevision.motivo_codigo)
    .orderBy(sql`count(*) DESC`, equiposMotivosRevision.motivo_codigo);
}

export async function porId(id: string, bd: BD = db) {
  const [fila] = await bd.select(CAMPOS_PUBLICOS).from(equipos).where(eq(equipos.id, id));
  if (!fila) return null;
  const motivos = await bd
    .select({ codigo: equiposMotivosRevision.motivo_codigo })
    .from(equiposMotivosRevision)
    .where(eq(equiposMotivosRevision.equipo_id, id));
  const residencia = fila.empleado_id
    ? ((await residencias([fila.empleado_id], bd)).get(fila.empleado_id) ?? null)
    : null;
  // El nombre de quien lo tiene, como en el listado. Sin él, la ficha que se
  // refresca tras prestar o cambiar el tenedor se quedaba sin nombre hasta
  // volver a abrirla.
  const [responsable] = fila.empleado_id
    ? await bd
        .select({ nombre: empleados.nombre })
        .from(empleados)
        .where(eq(empleados.id, fila.empleado_id))
    : [];
  return {
    ...fila,
    motivos_revision: motivos.map((m) => m.codigo),
    responsable_residencia: residencia,
    responsable_nombre: responsable?.nombre ?? null,
  };
}

/**
 * Dónde vive cada persona que trabaja en remoto: «Barranquilla, Atlántico —
 * Cra 45 #12-30». Solo las que tienen ciudad, que son las de Remoto (0022: al
 * salir de Remoto se borra).
 *
 * Se lee de la persona y NO se copia al equipo: si se muda y le cambian la
 * ficha, sus equipos dicen la dirección nueva sin que nadie los toque.
 */
async function residencias(ids: string[], bd: BD = db): Promise<Map<string, string>> {
  const salida = new Map<string, string>();
  if (ids.length === 0) return salida;
  const filas = await bd
    .select({
      id: empleados.id,
      ciudad: empleados.ciudad,
      departamento: empleados.departamento,
      pais: empleados.pais,
      direccion: empleados.direccion,
    })
    .from(empleados)
    .where(and(inArray(empleados.id, ids), isNotNull(empleados.ciudad)));
  for (const f of filas) {
    const lugar = [f.ciudad, f.departamento, f.pais === 'Estados Unidos' ? f.pais : null]
      .filter(Boolean)
      .join(', ');
    salida.set(f.id, f.direccion ? `${lugar} — ${f.direccion}` : lugar);
  }
  return salida;
}

/**
 * Alta de un equipo: la fila **y su movimiento `Alta`**, en una transacción.
 *
 * Las dos escrituras juntas no son una preferencia de estilo, son un
 * invariante comprobado: `verificar-datos.sql` §F exige que todo equipo tenga
 * exactamente un `Alta` y que sea su movimiento más antiguo. La versión
 * anterior de esta función insertaba solo en `equipos`, así que el primer alta
 * hecha desde la interfaz habría dejado el verificador en rojo — no al
 * crearla, sino la próxima vez que alguien lo corriera, que es cuando ya no se
 * sabe quién la metió.
 *
 * Se descubrió al conectar `NewDeviceModal`: mientras nadie escribía equipos,
 * el hueco no tenía forma de notarse. Los 186 del Excel sí traen su `Alta`,
 * porque el importador lo escribía a mano.
 *
 * `usuarioId` es obligatorio y no tiene valor por defecto: `movimientos`
 * existe para saber quién hizo qué, y un alta sin autor es justo lo que la
 * columna `NOT NULL` está impidiendo.
 */
export interface AccesorioNuevo {
  categoria: 'Monitor' | 'Teclado' | 'Mouse';
  etiqueta?: string | null;
  marca?: string | null;
  modelo?: string | null;
  serial?: string | null;
}

/**
 * `accesorios`: lo que viene con un equipo de mesa (pantalla, teclado,
 * mouse). Entran en la MISMA transacción que el desktop —o todos o ninguno: un
 * serial repetido en el mouse no deja un desktop huérfano a medio registrar— y
 * cada uno con su propio `Alta`, porque §F lo exige de todo equipo.
 *
 * Heredan del desktop dónde está, con quién y de quién es: vienen atados a él.
 * El vínculo (`equipo_principal_id`, 0024) es informativo, igual que en los
 * CE: mover luego el desktop no mueve sus partes.
 */
export async function crear(
  datos: typeof equipos.$inferInsert,
  contexto: ContextoEscritura,
  accesorios: AccesorioNuevo[] = [],
  bd: BD = db,
) {
  return bd.transaction(async (tx) => {
    const fila = await insertarConAlta(tx, datos, contexto);
    for (const a of accesorios) {
      await insertarConAlta(
        tx,
        {
          ...a,
          estado: fila.estado,
          sede_id: fila.sede_id,
          empleado_id: fila.empleado_id,
          empresa: fila.empresa,
          propiedad: fila.propiedad,
          // Un puesto de sala lo es entero: su pantalla y su teclado van en la
          // misma sala.
          centro_entrenamiento: fila.centro_entrenamiento,
          ubicacion_detalle: fila.ubicacion_detalle,
          equipo_principal_id: fila.id,
        },
        contexto,
      );
    }
    return fila;
  });
}

async function insertarConAlta(
  tx: Parameters<Parameters<BD['transaction']>[0]>[0],
  datos: typeof equipos.$inferInsert,
  contexto: ContextoEscritura,
) {
  const [fila] = await tx.insert(equipos).values(datos).returning(CAMPOS_PUBLICOS);

    await tx.insert(movimientos).values({
      equipo_id: fila.id,
      tipo: 'Alta',
      // Destino y no origen: antes del alta el equipo no estaba en ningún
      // sitio ni con nadie. Origen se queda NULL a propósito.
      sede_destino_id: fila.sede_id,
      empleado_destino_id: fila.empleado_id,
      usuario_app_id: contexto.usuarioId,
      observaciones: 'Alta manual desde la aplicación',
    });

    // El movimiento `Alta` ya deja rastro de que el equipo nació, pero no es
    // lo mismo: `movimientos` cuenta la vida del equipo y `auditoria` cuenta
    // quién tocó la base. El §5 pide la segunda.
    await repoAuditoria.registrar(
      {
        tabla: 'equipos',
        registro_id: fila.id,
        accion: 'crear',
        usuario_app_id: contexto.usuarioId,
        ip: contexto.ip,
        antes: null,
        despues: { etiqueta: fila.etiqueta, serial: fila.serial, estado: fila.estado },
      },
      tx,
    );

    return fila;
}

export async function actualizar(
  id: string,
  datos: Partial<typeof equipos.$inferInsert>,
  contexto: ContextoEscritura,
  bd: BD = db,
) {
  return bd.transaction(async (tx) => {
    // El «antes» se lee dentro de la transacción y con la misma proyección que
    // el «después»: una auditoría que solo guarde el resultado no permite
    // reconstruir qué cambió, que es justo para lo que se consulta.
    const [previo] = await tx.select(CAMPOS_PUBLICOS).from(equipos).where(eq(equipos.id, id));
    if (!previo) return null;

    const [fila] = await tx
      .update(equipos)
      .set(datos)
      .where(eq(equipos.id, id))
      .returning(CAMPOS_PUBLICOS);
    if (!fila) return null;

    // Solo los campos que de verdad cambiaron. Volcar la fila entera haría que
    // cada edición de una nota guardara treinta columnas idénticas y que nadie
    // pudiera ver de un vistazo qué se tocó.
    const antes: Record<string, unknown> = {};
    const despues: Record<string, unknown> = {};
    for (const clave of Object.keys(datos) as (keyof typeof fila)[]) {
      if (previo[clave] !== fila[clave]) {
        antes[clave] = previo[clave];
        despues[clave] = fila[clave];
      }
    }

    await repoAuditoria.registrar(
      {
        tabla: 'equipos',
        registro_id: id,
        accion: 'actualizar',
        usuario_app_id: contexto.usuarioId,
        ip: contexto.ip,
        antes,
        despues,
      },
      tx,
    );

    return fila;
  });
}

/**
 * El único punto del sistema que lee los campos cifrados. Quien llama es
 * responsable de haber comprobado el rol y de dejar la fila en `auditoria`.
 */
export async function descifrarSecretos(id: string, bd: BD = db) {
  const [fila] = await bd
    .select({
      bios: equipos.bios_password_cifrado,
      licencia: equipos.licencia_serial_cifrado,
    })
    .from(equipos)
    .where(eq(equipos.id, id));
  if (!fila) return null;
  return {
    bios_password: descifrar(fila.bios as Buffer | null),
    licencia_serial: descifrar(fila.licencia as Buffer | null),
  };
}

export async function historial(id: string, bd: BD = db) {
  return bd
    .select({
      id: movimientos.id,
      tipo: movimientos.tipo,
      fecha: movimientos.fecha,
      empleado_origen_id: movimientos.empleado_origen_id,
      empleado_destino_id: movimientos.empleado_destino_id,
      sede_origen_id: movimientos.sede_origen_id,
      sede_destino_id: movimientos.sede_destino_id,
      usuario_app_id: movimientos.usuario_app_id,
      observaciones: movimientos.observaciones,
      fecha_confirmacion: movimientos.fecha_confirmacion,
    })
    .from(movimientos)
    .where(eq(movimientos.equipo_id, id))
    .orderBy(desc(movimientos.fecha));
}

// ---------------------------------------------------------------------------
// Salas de entrenamiento
// ---------------------------------------------------------------------------
//
// Un **puesto** es un equipo de sala (`centro_entrenamiento`) que no es parte
// de otro: el computador. Sus **partes** son los equipos ligados a él por
// `equipo_principal_id` (0024): la pantalla, el teclado y, si tiene serial, el
// mouse. El mouse sin serial es un dato del computador (0027).
//
// Lo dado de baja no cuenta: está fuera de circulación, y un puesto con la
// pantalla de baja no tiene pantalla.

/**
 * La condición de «puesto completo», en SQL, sobre el alias `p`.
 *
 * Un portátil trae pantalla, teclado y touchpad: está completo por sí mismo.
 * Un equipo de mesa necesita pantalla, teclado y mouse (ligado, o sin serial).
 */
const PUESTO_COMPLETO = sql`(
  p.categoria::text <> 'Desktop'
  OR (
    EXISTS (SELECT 1 FROM equipos m WHERE m.equipo_principal_id = p.id
             AND m.categoria::text = 'Monitor' AND m.estado::text <> 'De baja')
    AND EXISTS (SELECT 1 FROM equipos t WHERE t.equipo_principal_id = p.id
             AND t.categoria::text = 'Teclado' AND t.estado::text <> 'De baja')
    AND (
      p.mouse_sin_serial
      OR EXISTS (SELECT 1 FROM equipos r WHERE r.equipo_principal_id = p.id
             AND r.categoria::text = 'Mouse' AND r.estado::text <> 'De baja')
    )
  )
)`;

export interface ResumenSala {
  sede_id: string | null;
  sede: string | null;
  /** `null`: equipos de sala sin la sala escrita. */
  sala: string | null;
  puestos: number;
  completos: number;
  en_mantenimiento: number;
}

/**
 * Una fila por sede y sala, con cuántos puestos tiene y cuántos están
 * completos. SQL crudo con cada columna calificada a mano por su alias: hay
 * subconsultas correlacionadas, y es justo el caso en que la interpolación de
 * drizzle resuelve contra la tabla equivocada sin decir nada (CLAUDE.md).
 */
export async function salas(bd: BD = db): Promise<ResumenSala[]> {
  const r = await bd.execute<{
    sede_id: string | null;
    sede: string | null;
    sala: string | null;
    puestos: number;
    completos: number;
    en_mantenimiento: number;
  }>(sql`
    SELECT p.sede_id, s.nombre AS sede, p.ubicacion_detalle AS sala,
           count(*)::int AS puestos,
           count(*) FILTER (WHERE ${PUESTO_COMPLETO})::int AS completos,
           count(*) FILTER (WHERE p.estado::text = 'En mantenimiento')::int AS en_mantenimiento
      FROM equipos p
      LEFT JOIN sedes s ON s.id = p.sede_id
     WHERE p.centro_entrenamiento
       AND p.equipo_principal_id IS NULL
       AND p.estado::text <> 'De baja'
     GROUP BY p.sede_id, s.nombre, p.ubicacion_detalle
     ORDER BY s.nombre NULLS LAST, p.ubicacion_detalle NULLS LAST`);
  return r.rows.map((f) => ({
    ...f,
    puestos: Number(f.puestos),
    completos: Number(f.completos),
    en_mantenimiento: Number(f.en_mantenimiento),
  }));
}

const RESUMEN_PUESTO = {
  id: equipos.id,
  etiqueta: equipos.etiqueta,
  serial: equipos.serial,
  categoria: equipos.categoria,
  marca: equipos.marca,
  modelo: equipos.modelo,
  nombre_equipo: equipos.nombre_equipo,
  estado: equipos.estado,
  mouse_sin_serial: equipos.mouse_sin_serial,
} as const;

/**
 * Los puestos de una sala, cada uno con sus partes.
 *
 * Dos consultas con los helpers tipados —sin SQL crudo, así drizzle califica
 * solo— en vez de un JOIN: un puesto con tres partes no se repite tres veces.
 * `sala === null` pide los de sala sin escribir.
 */
export async function puestosDeSala(sedeId: string | null, sala: string | null, bd: BD = db) {
  const principales = await bd
    .select(RESUMEN_PUESTO)
    .from(equipos)
    .where(
      and(
        eq(equipos.centro_entrenamiento, true),
        isNull(equipos.equipo_principal_id),
        sql`${equipos.estado}::text <> 'De baja'`,
        sedeId === null ? isNull(equipos.sede_id) : eq(equipos.sede_id, sedeId),
        sala === null ? isNull(equipos.ubicacion_detalle) : eq(equipos.ubicacion_detalle, sala),
      ),
    )
    .orderBy(asc(equipos.etiqueta));

  if (principales.length === 0) return [];

  const partes = await bd
    .select({ ...RESUMEN_PUESTO, equipo_principal_id: equipos.equipo_principal_id })
    .from(equipos)
    .where(
      and(
        inArray(
          equipos.equipo_principal_id,
          principales.map((p) => p.id),
        ),
        sql`${equipos.estado}::text <> 'De baja'`,
      ),
    )
    .orderBy(asc(equipos.categoria), asc(equipos.etiqueta));

  return principales.map((p) => {
    const suyas = partes.filter((x) => x.equipo_principal_id === p.id);
    const hay = (c: string) => suyas.some((x) => x.categoria === c);
    return {
      ...p,
      partes: suyas.map(({ equipo_principal_id: _, ...x }) => x),
      // La misma regla que PUESTO_COMPLETO, para la fila. El test contrasta
      // las dos: la tarjeta y la lista no pueden contar distinto.
      completo:
        p.categoria !== 'Desktop' ||
        (hay('Monitor') && hay('Teclado') && (p.mouse_sin_serial || hay('Mouse'))),
    };
  });
}

// ---------------------------------------------------------------------------
// Ubicaciones: equipos por empresa y sede, para las tarjetas de Inventario
// ---------------------------------------------------------------------------

export interface ConteoUbicacion {
  sede_id: string | null;
  estado: string;
  n: number;
}

/**
 * Los conteos que alimentan las tarjetas de «Ubicaciones», agrupados en
 * Postgres. Dos cortes, porque las tarjetas preguntan dos cosas distintas:
 *
 * - `por_empresa`: con la MISMA regla que el filtro por empresa del listado
 *   (D31): un equipo prestado cuenta en su dueña y en quien lo tiene. Si la
 *   tarjeta contara distinto que la lista que abre, el número sería decorativo.
 * - `por_sede`: todo lo que está físicamente en una sede, de quien sea.
 *
 * Ninguno de los dos cuenta los equipos de **salas de entrenamiento**
 * (`centro_entrenamiento`): son puestos de formación, no equipos del staff, y
 * tienen su propio apartado («Salas de entrenamiento»), que los cuenta por
 * puesto. Sumarlos aquí inflaba la tarjeta de la sede con cientos de equipos
 * que no son de nadie del equipo. La lista que abre la tarjeta los excluye
 * igual (`ce: false`), para que tarjeta y lista no cuenten distinto.
 *
 * SQL crudo con cada columna calificada por su alias (CLAUDE.md).
 */
export async function conteoUbicaciones(bd: BD = db) {
  const porEmpresa = await bd.execute<{ empresa: string; sede_id: string | null; estado: string; n: number }>(
    sql`SELECT x.empresa, x.sede_id, x.estado, count(*)::int AS n
          FROM (
            SELECT e.empresa::text AS empresa, e.sede_id, e.estado::text AS estado FROM equipos e
             WHERE NOT e.centro_entrenamiento
            UNION ALL
            SELECT e.prestado_a::text, e.sede_id, e.estado::text FROM equipos e
             WHERE e.prestado_a IS NOT NULL
               AND NOT e.centro_entrenamiento
          ) x
         GROUP BY x.empresa, x.sede_id, x.estado`,
  );
  const porSede = await bd.execute<{ sede_id: string | null; estado: string; n: number }>(
    sql`SELECT e.sede_id, e.estado::text AS estado, count(*)::int AS n
          FROM equipos e
         WHERE NOT e.centro_entrenamiento
         GROUP BY e.sede_id, e.estado`,
  );
  return {
    por_empresa: porEmpresa.rows.map((f) => ({ ...f, n: Number(f.n) })),
    por_sede: porSede.rows.map((f) => ({ ...f, n: Number(f.n) })),
  };
}
