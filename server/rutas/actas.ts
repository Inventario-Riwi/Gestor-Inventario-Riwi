/**
 * `/api/actas`. Etapa 5a: el acta en la base. El PDF es 5b.
 *
 * El acta se emite **sobre movimientos que ya ocurrieron** — no al revés. El
 * cliente manda la persona y los equipos; el servidor busca el movimiento que
 * documenta cada uno y se niega si no existe.
 */

import type { Express } from 'express';
import { z } from 'zod';

import { CHEQUEO_ITEMS } from '../../db/acta-formato.js';
import * as repoActas from '../../db/repositorios/actas.js';
import * as repoMovimientos from '../../db/repositorios/movimientos.js';
import { EquipoDeUsoExclusivo, EquipoNoAsignable } from '../../db/transiciones.js';
import { guardian } from '../autenticar.js';
import { asincrono, ErrorHttp, noEncontrado } from '../errores.js';
import { ruta } from '../permisos.js';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, {
  message: 'identificador inválido',
});

const esquemaEmitir = z.object({
  tipo: z.enum(['Entrega', 'Devolución']),
  /**
   * Ausente = `firmar`, y eso es deliberado: **un modo que muta datos no puede
   * ser el implícito**. La pantalla lo manda siempre explícito; una petición
   * que no lo traiga se comporta como antes de la 5c.
   */
  modo: z.enum(['firmar', 'ejecutar']).optional(),
  empleado_id: uuid,
  // Al menos uno: un acta sin equipos no documenta nada, y el tope evita que
  // una petición pida cinco mil bloqueos de fila en una sola transacción.
  // Sin repetidos: el mismo equipo dos veces choca contra `actas_equipos_pk`
  // a mitad de transacción, y es mejor decirlo antes de mover nada.
  equipos: z
    .array(uuid)
    .min(1, { message: 'un acta necesita al menos un equipo' })
    .max(50)
    .refine((v) => new Set(v).size === v.length, { message: 'hay un equipo repetido' }),
  observaciones: z.string().trim().max(2000).nullable().optional(),
  /** Devolución de un remoto en modo `ejecutar`: a qué sede regresan los equipos. */
  sede_regreso_id: uuid.nullable().optional(),
  /**
   * La sección 5 (D41). Solo cuenta en las entregas; el repositorio la
   * descarta en una devolución, cuyo formato no tiene esa sección.
   *
   * `instalado` es `.nullable()` y **no** `.optional()`: quien emite tiene que
   * decir `true`, `false` o `null` para cada item que mande. Dejarlo omitible
   * con un valor supuesto detrás sería reintroducir por la puerta de atrás el
   * valor por defecto que el formato prohíbe — un «Sí» que no afirmó nadie.
   *
   * Los items van por su nombre y no por posición: un array suelto de cuatro
   * booleanos se desalinea en silencio en cuanto la lista cambie de orden, y
   * lo que quedaría mal es un documento legal.
   */
  chequeo: z
    .array(
      z.object({
        item: z.enum(CHEQUEO_ITEMS),
        instalado: z.boolean().nullable(),
        observaciones: z.string().trim().max(500).nullable(),
      }),
    )
    .max(CHEQUEO_ITEMS.length)
    .refine((v) => new Set(v.map((c) => c.item)).size === v.length, {
      message: 'hay un item de chequeo repetido',
    })
    .nullable()
    .optional(),
});

function validar<T>(esquema: z.ZodType<T>, entrada: unknown): T {
  const r = esquema.safeParse(entrada);
  if (!r.success) {
    throw new ErrorHttp(400, 'Entrada inválida', {
      campos: r.error.issues.map((i) => ({ campo: i.path.join('.'), problema: i.message })),
    });
  }
  return r.data;
}

export function registrarRutasActas(app: Express): void {
  ruta(
    app,
    'get',
    '/api/actas',
    'autenticado',
    guardian,
    asincrono(async (req, res) => {
      const f = validar(z.object({ empleado: uuid.optional() }), req.query);
      res.json({ actas: await repoActas.listar(f) });
    }),
  );

  /**
   * Qué equipos puede firmar hoy esta persona. Antes de `/api/actas/:id` para
   * que «firmables» no se valide como un uuid.
   */
  ruta(
    app,
    'get',
    '/api/actas/firmables',
    'autenticado',
    guardian,
    asincrono(async (req, res) => {
      const f = validar(
        z.object({ empleado: uuid, tipo: z.enum(['Entrega', 'Devolución']) }),
        req.query,
      );
      // D59: en una entrega, también los que tiene y no se ofrecen, con el
      // porqué. En una devolución no aplica: lo que devuelve ya no lo tiene.
      res.json({
        equipos: await repoActas.firmables(f.empleado, f.tipo),
        no_ofrecidos: f.tipo === 'Entrega' ? await repoActas.noOfrecidos(f.empleado) : [],
      });
    }),
  );

  /**
   * El documento, en bytes. Antes de `/api/actas/:id` no hace falta —las rutas
   * no chocan— pero sí antes de nada que capture `:id` de forma más amplia.
   *
   * `Content-Disposition: attachment`: el PDF se descarga, no se abre dentro de
   * la página. Un visor embebido en la misma pantalla que lo emitió invita a
   * darlo por firmado.
   */
  ruta(
    app,
    'get',
    '/api/actas/:id/pdf',
    'autenticado',
    guardian,
    asincrono(async (req, res) => {
      const id = validar(uuid, req.params.id);
      const doc = await repoActas.pdfDe(id);
      if (!doc) {
        // Distingue las dos causas: no existe, o existe sin documento (las
        // emitidas en la 5a, antes de que hubiera PDF).
        const acta = await repoActas.porId(id);
        if (!acta) throw noEncontrado('Acta');
        throw new ErrorHttp(
          409,
          'Esa acta se emitió antes de que existiera la generación de PDF y no tiene documento.',
        );
      }

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${doc.consecutivo}.pdf"`,
      );
      // Para poder comprobar la descarga sin abrir el fichero.
      res.setHeader('X-Acta-Hash', doc.hash);
      res.setHeader('X-Acta-Plantilla', doc.plantilla);
      res.send(doc.pdf);
    }),
  );

  /**
   * «¿El documento guardado es el que estos datos producen?» — distinta de
   * «¿los bytes están intactos?», que la responde el hash contra el binario.
   */
  ruta(
    app,
    'get',
    '/api/actas/:id/verificar',
    'admin',
    guardian,
    asincrono(async (req, res) => {
      const id = validar(uuid, req.params.id);
      const r = await repoActas.recalcularHash(id);
      if (!r) throw noEncontrado('Acta');
      res.json({ ...r, coincide: r.hash_guardado === r.hash_recalculado });
    }),
  );

  ruta(
    app,
    'get',
    '/api/actas/:id',
    'autenticado',
    guardian,
    asincrono(async (req, res) => {
      const id = validar(uuid, req.params.id);
      const acta = await repoActas.porId(id);
      if (!acta) throw noEncontrado('Acta');
      res.json({ acta });
    }),
  );

  ruta(
    app,
    'post',
    '/api/actas',
    'autenticado',
    guardian,
    asincrono(async (req, res) => {
      const datos = validar(esquemaEmitir, req.body);
      const usuarioId = req.usuario?.id;
      if (!usuarioId) throw new ErrorHttp(401, 'Sesión requerida');

      try {
        const r = await repoActas.emitir(datos, { usuarioId, ip: req.ip ?? null });
        const acta = await repoActas.porId(r.acta.id);
        res.status(201).json({ acta });
      } catch (e) {
        // 409 y no 400: la petición está bien formada y lo que falla es el
        // estado de la base. «Ese equipo nunca se le entregó a esta persona»
        // es algo que era cierto ayer y puede serlo mañana.
        if (e instanceof repoActas.SinMovimientoQueDocumentar) {
          throw new ErrorHttp(409, e.message);
        }
        // Un dato que falta para mover el equipo (la sede a la que regresa
        // lo de un remoto): la petición está incompleta, no el estado mal.
        if (e instanceof repoMovimientos.FaltaDato) {
          throw new ErrorHttp(400, e.message);
        }
        // Un equipo de uso exclusivo (0028) o de infraestructura (D44) metido en
        // un acta de entrega: el mensaje dice cuál y qué hacer.
        if (e instanceof EquipoDeUsoExclusivo || e instanceof EquipoNoAsignable) {
          throw new ErrorHttp(409, e.message);
        }

        // Los dos del modo `ejecutar`. Los dos dicen QUÉ EQUIPO: un 409 que
        // solo dice que algo falló, sobre un acta de cuatro equipos, obliga a
        // adivinar cuál de los cuatro.
        if (e instanceof repoActas.EquipoNoSeDejaMover) {
          throw new ErrorHttp(409, e.message, {
            equipo_id: e.equipo_id,
            etiqueta: e.etiqueta,
            estado_actual: e.estado_actual,
            // El mismo `puedes` que devuelven las mutaciones, del catálogo.
            puedes: e.puedes,
          });
        }
        if (e instanceof repoActas.NoEstaANombreDe) {
          throw new ErrorHttp(409, e.message, {
            equipo_id: e.equipo_id,
            etiqueta: e.etiqueta,
            titular: e.titular,
          });
        }

        /**
         * 409 y no 400 (D42): la petición está bien formada y lo que falla es
         * el estado de la ficha, que era correcto ayer y lo será cuando alguien
         * le asigne la empresa.
         *
         * Va con `empleado_id` porque el mensaje pide una acción concreta sobre
         * una persona concreta, y la pantalla tiene que poder abrir ESA ficha
         * sin que quien emite la busque a mano.
         */
        if (e instanceof repoActas.EmpresaSinAsignar) {
          throw new ErrorHttp(409, e.message, {
            empleado_id: e.empleadoId,
            falta: 'empresa',
          });
        }
        if (e instanceof repoActas.EmpresaSinFormato) {
          throw new ErrorHttp(409, e.message, {
            empleado_id: e.empleadoId,
            falta: 'formato',
          });
        }

        if (e instanceof repoActas.EmpleadoNoEncontrado) throw noEncontrado('Empleado');
        if (e instanceof repoActas.EquipoNoEncontrado) throw noEncontrado('Equipo');
        throw e;
      }
    }),
  );
}
