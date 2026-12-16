/**
 * Traslados que escribe la propia aplicación, no los que se piden a mano.
 *
 * Son los que hacen que la sede de un equipo siga a quien lo tiene: un remoto
 * al que se le entrega en casa, una persona que cambia de sede, y desde D57
 * quien tiene un equipo prestado.
 *
 * Vive aparte de `movimientos.ts` para que `equipos.ts` (`fijarTenedor`) pueda
 * usarlo: `movimientos.ts` ya importa de `equipos.ts`, y al revés sería un
 * ciclo.
 */

import { and, eq, isNull, sql } from 'drizzle-orm';

import type { BD, Ejecutor } from '../cliente.js';
import { empleados, equipos, movimientos, sedes } from '../esquema.js';
import * as repoAuditoria from './auditoria.js';

export type Tx = Parameters<Parameters<BD['transaction']>[0]>[0];

/** Un equipo del responsable no se pudo mover porque ya estaba viajando. */
export class EquipoEnTraslado extends Error {
  constructor(public readonly etiquetas: string[]) {
    super(
      `No se puede cambiar la sede: ${etiquetas.join(', ')} tiene${etiquetas.length === 1 ? '' : 'n'} un traslado en curso. Hay que confirmarlo primero.`,
    );
  }
}

/**
 * El id de la sede «Remoto», o `null` si no existe. Se reconoce por no tener
 * ciudad —la semilla lo dice: «Remoto no es un lugar»—, no por el nombre, que
 * es lo mismo que hace la ficha del colaborador.
 */
export async function sedeRemota(tx: Ejecutor): Promise<string | null> {
  const [fila] = await tx
    .select({ id: sedes.id })
    .from(sedes)
    .where(isNull(sedes.ciudad))
    .limit(1);
  return fila?.id ?? null;
}

export async function tieneTrasladoAbierto(tx: Ejecutor, equipoId: string): Promise<boolean> {
  const [fila] = await tx
    .select({ id: movimientos.id })
    .from(movimientos)
    .where(
      and(
        eq(movimientos.equipo_id, equipoId),
        eq(movimientos.tipo, 'Traslado'),
        isNull(movimientos.fecha_confirmacion),
      ),
    )
    .limit(1);
  return Boolean(fila);
}

/** La sede de una persona, o `null` si no tiene. */
export async function sedeDe(tx: Ejecutor, empleadoId: string): Promise<string | null> {
  const [fila] = await tx
    .select({ sede_id: empleados.sede_id })
    .from(empleados)
    .where(eq(empleados.id, empleadoId));
  return fila?.sede_id ?? null;
}

/**
 * Un Traslado escrito por la aplicación, no pedido a mano.
 *
 * `confirmado`: el equipo ya está allí —se le entregó en la mano a quien
 * vive en ese sitio—, así que el traslado nace cerrado y la sede se mueve en
 * el acto. Sin confirmar, queda viajando y la sede cambia al confirmar la
 * llegada, como cualquier traslado (D13).
 */
export async function trasladar(
  tx: Tx,
  equipoId: string,
  origen: string | null,
  destino: string,
  contexto: { usuarioId: string; ip: string | null },
  opciones: { confirmado: boolean; observaciones: string },
) {
  if (origen === destino) return;
  const [mov] = await tx
    .insert(movimientos)
    .values({
      equipo_id: equipoId,
      tipo: 'Traslado',
      sede_origen_id: origen,
      sede_destino_id: destino,
      usuario_app_id: contexto.usuarioId,
      observaciones: opciones.observaciones,
      fecha_confirmacion: opciones.confirmado ? sql`now()` : null,
    })
    .returning({ id: movimientos.id });
  if (opciones.confirmado) {
    await tx.update(equipos).set({ sede_id: destino }).where(eq(equipos.id, equipoId));
  }
  await repoAuditoria.registrar(
    {
      tabla: 'equipos',
      registro_id: equipoId,
      accion: opciones.confirmado ? 'seguir_al_responsable' : 'regresar_de_remoto',
      usuario_app_id: contexto.usuarioId,
      ip: contexto.ip,
      antes: { sede_id: origen },
      despues: { sede_id: opciones.confirmado ? destino : origen, movimiento_id: mov.id },
    },
    tx,
  );
}

/**
 * D57: un equipo prestado está en la sede de quien lo tiene.
 *
 * Traslado confirmado, como el de un remoto: el equipo se le entrega en la
 * mano, así que ya está allí. Devuelve la sede en la que queda.
 *
 * No mueve nada si la persona no tiene sede —no hay dónde llevarlo— ni si ya
 * está allí. Si el equipo está viajando, no se mueve: un segundo traslado
 * encima de uno abierto dejaría dos destinos a la vez.
 */
export async function seguirAlTenedor(
  tx: Tx,
  equipo: { id: string; sede_id: string | null; nombre: string },
  tenedorId: string,
  contexto: { usuarioId: string; ip: string | null },
): Promise<string | null> {
  const destino = await sedeDe(tx, tenedorId);
  if (!destino || destino === equipo.sede_id) return equipo.sede_id;
  if (await tieneTrasladoAbierto(tx, equipo.id)) throw new EquipoEnTraslado([equipo.nombre]);
  await trasladar(tx, equipo.id, equipo.sede_id, destino, contexto, {
    confirmado: true,
    observaciones: 'Prestado: queda en la sede de quien lo tiene.',
  });
  return destino;
}
