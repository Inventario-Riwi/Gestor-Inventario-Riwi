/**
 * Altas de equipo y agregados.
 *
 * Las dos cosas que la etapa 4b añadió del lado del servidor: que `POST
 * /api/equipos` escriba la fila **y su movimiento `Alta`** en la misma
 * transacción, y que `GET /api/equipos/resumen` cuente en Postgres.
 *
 * La primera suite existe porque el fallo ya estaba puesto: `crear()` insertaba
 * solo en `equipos`. Mientras nadie escribiera equipos desde la aplicación no
 * se notaba —las 186 filas del Excel las trajo el importador, que sí escribía
 * su `Alta`— y el síntoma habría salido en `verificar-datos.sql` §F días
 * después del alta que lo causó, cuando ya no se sabe cuál fue.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import {
  ambito,
  arrancar,
  auditoriaDe,
  borrarEmpleados,
  borrarEquipos,
  Cliente,
  comprobarBaseDeTest,
  contarEquiposConEtiqueta,
  contarAuditoria,
  crearEmpleado,
  ligarPuestoCe,
  estadoDe,
  licenciaTipoDe,
  marcarEquipo,
  marcarNoAsignable,
  movimientosDe,
  primeraSede,
  puestosEnSalaSql,
  segundaSede,
  contarEmpleadosActivosSql,
  contarEquiposSql,
  contarEquiposDeSalaSql,
  equiposPorClaseSql,
  equiposEmpresaSedeSql,
  equiposEnSedeSql,
  borrarSedes,
  sedeDe,
  sedePorNombre,
  trasladoAbiertoDe,
  type Servidor,
  type UsuarioDePrueba,
} from './ayuda.js';

let servidor: Servidor;

before(async () => {
  comprobarBaseDeTest();
  servidor = await arrancar();
});

after(async () => {
  await servidor.cerrar();
});

const nuevo = () => new Cliente(servidor.url);

// ---------------------------------------------------------------------------
// El alta escribe en `equipos` y `movimientos`, o no escribe nada
// ---------------------------------------------------------------------------
//
// Regla 5 del proyecto e invariante F de `verificar-datos.sql`: todo equipo
// tiene exactamente un `Alta`, y es su movimiento más antiguo. Se prueba por
// los dos lados: que el alta buena deje las dos filas y que la rechazada no
// deje ninguna.

describe('equipos: el alta escribe también su movimiento', () => {
  const suite = ambito('alta');
  let admin: UsuarioDePrueba;
  let sede: string;
  let empleado: string;
  const creados: string[] = [];
  let c: Cliente;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    sede = await primeraSede();
    empleado = await crearEmpleado(`${suite.prefijo}receptor`);
    c = nuevo();
    await c.entrar(admin.email, admin.password);
  });

  after(async () => {
    await borrarEquipos(creados);
    await borrarEmpleados([empleado]);
    await suite.limpiar();
  });

  it('deja exactamente un Alta, con su autor y su destino', async () => {
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}ALTA1`,
      marca: 'Dell',
      modelo: 'Latitude 5440',
      serial: `SN-${suite.prefijo}ALTA1`,
      estado: 'Disponible',
      sede_id: sede,
    });
    assert.equal(r.estado, 201);
    const { equipo } = r.cuerpo as { equipo: { id: string } };
    creados.push(equipo.id);

    const movs = await movimientosDe(equipo.id);
    assert.equal(movs.length, 1, 'un alta escribe un movimiento y solo uno');
    assert.equal(movs[0].tipo, 'Alta');
    assert.equal(movs[0].sede_destino_id, sede, 'el destino es la sede del equipo');
    assert.equal(movs[0].usuario_app_id, admin.id, 'el autor es quien hizo la petición');
  });

  it('el destino recoge al responsable cuando lo hay', async () => {
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}ALTA2`,
      marca: 'HP',
      modelo: 'EliteBook 840',
      serial: `SN-${suite.prefijo}ALTA2`,
      estado: 'Asignado',
      empleado_id: empleado,
      sede_id: sede,
    });
    assert.equal(r.estado, 201);
    const { equipo } = r.cuerpo as { equipo: { id: string } };
    creados.push(equipo.id);

    const movs = await movimientosDe(equipo.id);
    assert.equal(movs.length, 1);
    assert.equal(movs[0].empleado_destino_id, empleado);
  });

  // El otro lado. Sin esto, un `crear` que insertara el equipo y fallara al
  // escribir el movimiento pasaría los dos tests de arriba y dejaría basura.
  it('un alta rechazada no deja ni el equipo ni el movimiento', async () => {
    const etiqueta = `${suite.prefijo}ALTA3`;
    // 'Asignado' sin responsable viola equipos_asignado_implica_empleado.
    const r = await c.post('/api/equipos', {
      categoria: 'Mouse',
      etiqueta,
      estado: 'Asignado',
    });
    assert.equal(r.estado, 409);
    assert.equal(await contarEquiposConEtiqueta(etiqueta), 0, 'no quedó el equipo a medias');
  });

  /**
   * La regla 5 del proyecto por su otra cara: si el `PATCH` pudiera mover el
   * estado, existiría una forma de cambiar un equipo sin escribir su
   * movimiento, y el historial tendría agujeros que nadie ve.
   *
   * El 409 y no un descarte silencioso: `.omit()` a secas devolvería 200 sin
   * hacer lo que le pidieron, que es el mismo fallo que tenía `costo`.
   */
  it('el PATCH no puede mover estado, responsable ni sede', async () => {
    const id = creados[0];
    const antes = await movimientosDe(id);

    for (const [campo, valor] of [
      ['estado', 'De baja'],
      ['empleado_id', empleado],
      ['sede_id', sede],
    ] as const) {
      const r = await c.patch(`/api/equipos/${id}`, { [campo]: valor });
      assert.equal(r.estado, 409, `${campo} debería rechazarse`);
      const cuerpo = r.cuerpo as { error: string; campo: string };
      assert.equal(cuerpo.campo, campo);
      // El mensaje tiene que decir por dónde va, no solo que no.
      assert.match(cuerpo.error, /POST \/api\/equipos/, cuerpo.error);
    }

    assert.deepEqual(
      (await movimientosDe(id)).length,
      antes.length,
      'ninguno de los tres intentos escribió nada',
    );
    assert.equal(await estadoDe(id), 'Disponible', 'y el estado sigue donde estaba');
  });

  /**
   * Las notas del importador son el único rastro de lo que decía la hoja sobre
   * los responsables que no eran personas, y `verificar-datos.sql` §A cuenta
   * con ellas. Editar las notas no puede llevárselas por delante.
   *
   * Aquí se comprueba el contrato que la interfaz usa: el `PATCH` guarda lo que
   * se le manda, así que quien parte y vuelve a unir el texto es `NotasEquipo`.
   * Lo que este test fija es que la parte de origen SOBREVIVE a una edición
   * hecha como la hace la vista.
   */
  it('editar las notas conserva el rastro del importador', async () => {
    const r0 = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}NOTAS`,
      estado: 'Disponible',
      notas: 'USUARIO RESPONSABLE de origen: "POLIZA DE SEGURO"',
    });
    assert.equal(r0.estado, 201, JSON.stringify(r0.cuerpo));
    const id = (r0.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);

    // Lo que manda la vista al añadir una observación: las dos partes unidas.
    const r = await c.patch(`/api/equipos/${id}`, {
      notas: 'USUARIO RESPONSABLE de origen: "POLIZA DE SEGURO" | teclado en inglés',
    });
    assert.equal(r.estado, 200);

    const { equipo } = (await c.get(`/api/equipos/${id}`)).cuerpo as {
      equipo: { notas: string };
    };
    assert.match(equipo.notas, /POLIZA DE SEGURO/, 'el rastro del origen sigue ahí');
    assert.match(equipo.notas, /teclado en inglés/);
  });

  it('las notas del alta llegan a la base', async () => {
    // Existían en el esquema desde la 0000 y el formulario no podía escribirlas.
    const r = await c.post('/api/equipos', {
      categoria: 'Monitor',
      etiqueta: `${suite.prefijo}NOTAS2`,
      estado: 'Disponible',
      notas: 'Llegó con el cable suelto',
    });
    assert.equal(r.estado, 201);
    const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);

    const { equipo } = (await c.get(`/api/equipos/${id}`)).cuerpo as {
      equipo: { notas: string | null };
    };
    assert.equal(equipo.notas, 'Llegó con el cable suelto');
  });

  it('lo que el PATCH sí edita sigue funcionando', async () => {
    // Que el bloqueo de arriba no se haya llevado por delante la edición de la
    // ficha: sin esto, un `.omit()` de más pasaría los dos tests.
    const id = creados[0];
    const r = await c.patch(`/api/equipos/${id}`, { notas: 'teclado ES', ram: '32 GB' });
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));
    const { equipo } = r.cuerpo as { equipo: { notas: string; ram: string } };
    assert.equal(equipo.notas, 'teclado ES');
    assert.equal(equipo.ram, '32 GB');
  });

  it('el costo que manda el formulario llega a la base', async () => {
    const r = await c.post('/api/equipos', {
      categoria: 'Monitor',
      etiqueta: `${suite.prefijo}ALTA4`,
      marca: 'LG',
      modelo: '24MK430H',
      serial: `SN-${suite.prefijo}ALTA4`,
      estado: 'Disponible',
      costo: '1250000.00',
    });
    assert.equal(r.estado, 201);
    const { equipo } = r.cuerpo as { equipo: { id: string; costo: string | null } };
    creados.push(equipo.id);
    assert.equal(equipo.costo, '1250000.00');
  });

  it('un costo con formato de miles se rechaza, no se trunca', async () => {
    const r = await c.post('/api/equipos', {
      categoria: 'Monitor',
      etiqueta: `${suite.prefijo}ALTA5`,
      estado: 'Disponible',
      costo: '1.250.000,00',
    });
    assert.equal(r.estado, 400);
  });

  // Lo que el formulario ya no manda, y que la BD no debe recibir por su
  // cuenta: una condición sobre un portátil rompe `verificar-datos.sql` §D.
  it('no inventa condición ni fecha de compra', async () => {
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}ALTA6`,
      marca: 'Lenovo',
      modelo: 'T14',
      serial: `SN-${suite.prefijo}ALTA6`,
      estado: 'Disponible',
    });
    assert.equal(r.estado, 201);
    const { equipo } = r.cuerpo as {
      equipo: { id: string; condicion: string | null; fecha_compra: string | null };
    };
    creados.push(equipo.id);
    assert.equal(equipo.condicion, null, 'un portátil no puede llevar condición (§D)');
    assert.equal(equipo.fecha_compra, null, 'la fecha de compra no se sabe: no se rellena');
  });
});

// ---------------------------------------------------------------------------
// El resumen agregado
// ---------------------------------------------------------------------------

describe('equipos: el resumen cuenta en Postgres', () => {
  const suite = ambito('resumen');
  let admin: UsuarioDePrueba;
  const creados: string[] = [];
  let c: Cliente;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    c = nuevo();
    await c.entrar(admin.email, admin.password);
  });

  after(async () => {
    await borrarEquipos(creados);
    await suite.limpiar();
  });

  // 'resumen' se registra antes que '/:id'. Si alguien las reordena, esto
  // devuelve 400 por uuid inválido en vez del resumen — el modo de fallo que
  // el comentario del fichero de rutas anuncia.
  it('la ruta no la intercepta /api/equipos/:id', async () => {
    const r = await c.get('/api/equipos/resumen');
    assert.equal(r.estado, 200);
    const cuerpo = r.cuerpo as { total: number; por_estado: unknown[] };
    assert.equal(typeof cuerpo.total, 'number');
    assert.ok(Array.isArray(cuerpo.por_estado));
  });

  it('los grupos suman el total, y el total cuadra con el listado', async () => {
    const resumen = (await c.get('/api/equipos/resumen')).cuerpo as {
      total: number;
      por_estado: { estado: string; equipos: number }[];
      por_categoria: { categoria: string; equipos: number }[];
    };

    const suma = (xs: { equipos: number }[]) => xs.reduce((a, x) => a + x.equipos, 0);
    assert.equal(suma(resumen.por_estado), resumen.total, 'por_estado suma el total');
    assert.equal(suma(resumen.por_categoria), resumen.total, 'por_categoria suma el total');

    // Contra otra ruta que cuenta lo mismo por su cuenta: si el GROUP BY
    // contara mal, este otro número seguiría estando bien.
    const listado = (await c.get('/api/equipos?porPagina=1')).cuerpo as { total: number };
    assert.equal(resumen.total, listado.total);
  });

  it('un alta nueva mueve el conteo de su estado en uno', async () => {
    const antes = (await c.get('/api/equipos/resumen')).cuerpo as {
      total: number;
      por_estado: { estado: string; equipos: number }[];
    };
    const disponiblesAntes = antes.por_estado.find((e) => e.estado === 'Disponible')?.equipos ?? 0;

    const r = await c.post('/api/equipos', {
      categoria: 'Teclado',
      etiqueta: `${suite.prefijo}RES1`,
      marca: 'Logitech',
      modelo: 'K120',
      serial: `SN-${suite.prefijo}RES1`,
      estado: 'Disponible',
    });
    assert.equal(r.estado, 201);
    creados.push((r.cuerpo as { equipo: { id: string } }).equipo.id);

    const despues = (await c.get('/api/equipos/resumen')).cuerpo as {
      total: number;
      por_estado: { estado: string; equipos: number }[];
    };
    assert.equal(despues.total, antes.total + 1);
    assert.equal(
      despues.por_estado.find((e) => e.estado === 'Disponible')?.equipos ?? 0,
      disponiblesAntes + 1,
    );
  });

  // D55: cada desglose nuevo del dashboard reparte el MISMO total del staff.
  // Un desglose que no suma el total contaría de más o perdería equipos, y en
  // un gráfico eso no se nota a ojo.
  it('empresa, sede y clase reparten el total del staff, y la actividad no trae salas', async () => {
    const r = (await c.get('/api/equipos/resumen')).cuerpo as {
      total: number;
      por_empresa: { n: number }[];
      por_sede: { total: number; asignados: number; disponibles: number }[];
      clases: { equipo: number; periferico: number };
      por_revisar: number;
      disponibles_por_categoria: { n: number }[];
      por_estado: { estado: string; equipos: number }[];
      recientes: { equipo_id: string }[];
    };
    const suma = (xs: number[]) => xs.reduce((a, x) => a + x, 0);
    assert.equal(suma(r.por_empresa.map((x) => x.n)), r.total, 'por_empresa suma el total');
    assert.equal(suma(r.por_sede.map((x) => x.total)), r.total, 'por_sede suma el total');
    assert.equal(r.clases.equipo + r.clases.periferico, r.total, 'las dos clases suman el total');
    assert.equal(
      suma(r.disponibles_por_categoria.map((x) => x.n)),
      r.por_estado.find((e) => e.estado === 'Disponible')?.equipos ?? 0,
      'los disponibles por tipo suman los disponibles',
    );
    for (const s of r.por_sede) assert.ok(s.asignados + s.disponibles <= s.total);
    assert.ok(r.recientes.length <= 8);
    // Contra SQL, no contra la API: ningún movimiento reciente es de una sala.
    const ids = r.recientes.map((m) => m.equipo_id);
    if (ids.length > 0) {
      const deSala = await contarEquiposDeSalaSql(ids);
      assert.equal(deSala, 0, 'la actividad reciente trajo un equipo de sala');
    }
  });

  // D53: el dashboard separa staff y salas. Por los dos lados: un alta de sala
  // mueve `salas` y no el staff; staff + salas da la tabla entera, contada en SQL.
  it('un equipo de sala cuenta en «salas» y no en el staff, y las dos partes dan el total', async () => {
    type R = { total: number; salas: { total: number; por_estado: { estado: string; equipos: number }[] } };
    const antes = (await c.get('/api/equipos/resumen')).cuerpo as R;

    const r = await c.post('/api/equipos', {
      categoria: 'Teclado',
      etiqueta: `${suite.prefijo}RESSALA`,
      serial: `SN-${suite.prefijo}RESSALA`,
      estado: 'Disponible',
      centro_entrenamiento: true,
      ubicacion_detalle: `${suite.prefijo} Sala resumen`,
    });
    assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
    creados.push((r.cuerpo as { equipo: { id: string } }).equipo.id);

    const despues = (await c.get('/api/equipos/resumen')).cuerpo as R;
    assert.equal(despues.total, antes.total, 'el staff no se movió');
    assert.equal(despues.salas.total, antes.salas.total + 1, 'las salas sí');
    assert.equal(
      despues.salas.por_estado.reduce((a, e) => a + e.equipos, 0),
      despues.salas.total,
      'salas.por_estado suma salas.total',
    );
    assert.equal(despues.total + despues.salas.total, await contarEquiposSql(), 'staff + salas = la tabla entera');
  });
});

// ---------------------------------------------------------------------------
// La bandeja se vacía: cerrar motivos y fijar quién tiene un préstamo (5e)
// ---------------------------------------------------------------------------
//
// Los casos se escriben desde `docs/decisiones-05.md`, no desde el código: D31
// dice que el filtro de una empresa incluye lo que tiene PRESTADO, y el encargo
// de la interfaz dice que `PROPIEDAD_AMBIGUA` y `RESPONSABLE_EN_CONFLICTO`
// tienen que ser resolubles y no solo visibles.

describe('bandeja: los motivos se cierran, y el último baja la marca', () => {
  const suite = ambito('bandeja');
  let admin: UsuarioDePrueba;
  let sedeA: string;
  let empleado: string;
  const creados: string[] = [];
  let c: Cliente;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    sedeA = await primeraSede();
    empleado = await crearEmpleado(`${suite.prefijo}tenedor`);
    c = nuevo();
    await c.entrar(admin.email, admin.password);
  });

  after(async () => {
    await borrarEquipos(creados);
    await borrarEmpleados([empleado]);
    await suite.limpiar();
  });

  /** Un equipo con los motivos que se le pidan, ya marcado. */
  const marcado = async (etiqueta: string, motivos: string[], serial?: string) => {
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta,
      serial: serial ?? `SN-${etiqueta}`,
      estado: 'Disponible',
      sede_id: sedeA,
    });
    assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
    const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);
    await marcarEquipo(id, motivos);
    return id;
  };

  it('cerrar un motivo de varios lo quita y deja la marca puesta', async () => {
    const id = await marcado(`${suite.prefijo}B1`, ['PROPIEDAD_AMBIGUA', 'SIN_MARCA']);

    const r = await c.pedir('DELETE', `/api/equipos/${id}/motivos/PROPIEDAD_AMBIGUA`);
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));

    const { equipo } = r.cuerpo as {
      equipo: { motivos_revision: string[]; requiere_revision: boolean };
    };
    assert.deepEqual(equipo.motivos_revision, ['SIN_MARCA']);
    assert.equal(equipo.requiere_revision, true, 'queda uno: la marca sigue');

    // El caso estático de `api.test.ts` comprueba que la LLAMADA está escrita.
    // Este comprueba que la fila LLEGA. Hacen falta los dos: una llamada dentro
    // de un  que nunca se cumple pasaría el primero y fallaría este.
    assert.equal(await contarAuditoria(id, 'cerrar_motivo'), 1);
  });

  it('cerrar el ULTIMO baja la marca, que es el mismo hecho', async () => {
    const id = await marcado(`${suite.prefijo}B2`, ['PROPIEDAD_AMBIGUA']);

    const r = await c.pedir('DELETE', `/api/equipos/${id}/motivos/PROPIEDAD_AMBIGUA`);
    assert.equal(r.estado, 200);

    const { equipo } = r.cuerpo as {
      equipo: { motivos_revision: string[]; requiere_revision: boolean };
    };
    assert.deepEqual(equipo.motivos_revision, []);
    assert.equal(equipo.requiere_revision, false, 'sin motivos no hay marca (0006)');
  });

  it('cerrar un motivo que no esta puesto: 409, no un 200 que no hizo nada', async () => {
    const id = await marcado(`${suite.prefijo}B3`, ['SIN_MARCA']);
    const r = await c.pedir('DELETE', `/api/equipos/${id}/motivos/PROPIEDAD_AMBIGUA`);
    assert.equal(r.estado, 409);
  });

  it('un codigo inventado: 400, y no un cero silencioso', async () => {
    const id = await marcado(`${suite.prefijo}B4`, ['SIN_MARCA']);
    const r = await c.pedir('DELETE', `/api/equipos/${id}/motivos/NO_EXISTE`);
    assert.equal(r.estado, 400);
  });

  /**
   * El caso que impide cerrar la limpieza en falso, y viene de la etapa 2: la
   * marca es lo que saca la fila del índice único parcial. Bajarla con el
   * duplicado todavía dentro tiene que rebotar en Postgres, no aquí.
   */
  it('no se cierra el ultimo motivo si el duplicado sigue ahi', async () => {
    const choque = `SN-${suite.prefijo}CHOQUE`;
    const uno = await marcado(`${suite.prefijo}B5a`, ['SERIAL_DUPLICADO'], choque);
    const dos = await marcado(`${suite.prefijo}B5b`, ['SERIAL_DUPLICADO'], choque);

    // El primero sí puede salir: mientras el otro siga marcado, el índice solo
    // ve una fila limpia con ese serial.
    assert.equal(
      (await c.pedir('DELETE', `/api/equipos/${uno}/motivos/SERIAL_DUPLICADO`)).estado,
      200,
    );
    // El segundo no: dejarlo salir pondría dos filas limpias con el mismo
    // serial, que es justo lo que el índice existe para impedir.
    const r = await c.pedir('DELETE', `/api/equipos/${dos}/motivos/SERIAL_DUPLICADO`);
    assert.notEqual(r.estado, 200, `el segundo no deberia poder cerrarse, dio ${r.estado}`);
  });

  it('fijar quien tiene un equipo prestado, y solo si esta prestado', async () => {
    const id = await marcado(`${suite.prefijo}B6`, ['RESPONSABLE_EN_CONFLICTO']);

    // Disponible: no aplica, y el 409 dice cuál es la operación buena.
    const antes = await c.post(`/api/equipos/${id}/tenedor`, { empleado_id: empleado });
    assert.equal(antes.estado, 409);
    assert.match((antes.cuerpo as { error: string }).error, /asignar/i);

    assert.equal((await c.post(`/api/equipos/${id}/prestar`, { prestado_a: 'ISF' })).estado, 200);

    const r = await c.post(`/api/equipos/${id}/tenedor`, { empleado_id: empleado });
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));
    const { equipo } = r.cuerpo as { equipo: { empleado_id: string | null; estado: string } };
    assert.equal(equipo.empleado_id, empleado);
    assert.equal(equipo.estado, 'Prestado', 'fijar el tenedor NO mueve el estado');

    // Y se puede volver a dejar sin decidir.
    const vacia = await c.post(`/api/equipos/${id}/tenedor`, { empleado_id: null });
    assert.equal((vacia.cuerpo as { equipo: { empleado_id: null } }).equipo.empleado_id, null);

    // Dos escrituras, dos filas. Y el 409 de antes NO escribió ninguna:
    // auditar un intento rechazado diría que alguien cambió algo.
    assert.equal(await contarAuditoria(id, 'fijar_tenedor'), 2);
  });
});

// ---------------------------------------------------------------------------
// D31: la empresa que TIENE un equipo también lo ve
// ---------------------------------------------------------------------------

describe('equipos: el filtro por empresa incluye lo prestado (D31)', () => {
  const suite = ambito('empresafiltro');
  let admin: UsuarioDePrueba;
  let sedeA: string;
  const creados: string[] = [];
  let c: Cliente;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    sedeA = await primeraSede();
    c = nuevo();
    await c.entrar(admin.email, admin.password);
  });

  after(async () => {
    await borrarEquipos(creados);
    await suite.limpiar();
  });

  it('sale en la lista del dueno Y en la de quien lo tiene', async () => {
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}PRESTADO`,
      serial: `SN-${suite.prefijo}PRESTADO`,
      estado: 'Disponible',
      sede_id: sedeA,
      empresa: 'BBL Labs',
    });
    assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
    const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);

    assert.equal((await c.post(`/api/equipos/${id}/prestar`, { prestado_a: 'RIWI' })).estado, 200);

    const saleEn = async (empresa: string) => {
      const p = await c.get(
        `/api/equipos?empresa=${encodeURIComponent(empresa)}&q=${suite.prefijo}PRESTADO`,
      );
      return (p.cuerpo as { filas: { id: string }[] }).filas.some((f) => f.id === id);
    };

    assert.ok(await saleEn('BBL Labs'), 'el dueno tiene que verlo');
    assert.ok(await saleEn('RIWI'), 'quien lo tiene en la mano, tambien: es lo que D31 compro');
    assert.ok(!(await saleEn('Sin clasificar')), 'y nadie mas');
  });

  // 0021: Emerald Fire es dueña y prestataria como las otras dos. Se prueban
  // los dos papeles, porque son dos enums y podría faltar en uno solo.
  it('Emerald Fire presta y recibe prestado, y sale en las dos listas', async () => {
    const crear = async (sufijo: string, empresa: string) => {
      const r = await c.post('/api/equipos', {
        categoria: 'Portátil',
        etiqueta: `${suite.prefijo}${sufijo}`,
        serial: `SN-${suite.prefijo}${sufijo}`,
        estado: 'Disponible',
        sede_id: sedeA,
        empresa,
      });
      assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
      const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
      creados.push(id);
      return id;
    };
    const saleEn = async (empresa: string, sufijo: string, id: string) => {
      const p = await c.get(
        `/api/equipos?empresa=${encodeURIComponent(empresa)}&q=${suite.prefijo}${sufijo}`,
      );
      return (p.cuerpo as { filas: { id: string }[] }).filas.some((f) => f.id === id);
    };

    const suyo = await crear('EFPRESTA', 'Emerald Fire');
    const r1 = await c.post(`/api/equipos/${suyo}/prestar`, { prestado_a: 'BBL Labs' });
    assert.equal(r1.estado, 200, JSON.stringify(r1.cuerpo));
    assert.ok(await saleEn('Emerald Fire', 'EFPRESTA', suyo), 'la dueña tiene que verlo');
    assert.ok(await saleEn('BBL Labs', 'EFPRESTA', suyo), 'y quien lo tiene prestado');

    const ajeno = await crear('EFRECIBE', 'RIWI');
    const r2 = await c.post(`/api/equipos/${ajeno}/prestar`, { prestado_a: 'Emerald Fire' });
    assert.equal(r2.estado, 200, JSON.stringify(r2.cuerpo));
    assert.ok(await saleEn('Emerald Fire', 'EFRECIBE', ajeno), 'quien lo recibe tiene que verlo');

    // Y no se presta a sí misma: el lado que debe rechazar.
    const propio = await crear('EFPROPIO', 'Emerald Fire');
    const r3 = await c.post(`/api/equipos/${propio}/prestar`, { prestado_a: 'Emerald Fire' });
    assert.notEqual(r3.estado, 200, 'se prestó a sí misma');
  });

  it('los conteos por empresa vienen con el listado y traen las cuatro claves', async () => {
    const p = await c.get('/api/equipos?porPagina=1');
    const { conteos_empresa } = p.cuerpo as { conteos_empresa: Record<string, number> };
    for (const clave of ['RIWI', 'BBL Labs', 'Emerald Fire', 'Sin clasificar']) {
      assert.ok(
        clave in conteos_empresa,
        `falta la clave "${clave}": GROUP BY no devuelve grupos vacios, y sin rellenarlos ` +
          `la interfaz no distingue "ninguno" de "no se pudo contar"`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// La tabla dice quién tiene cada equipo, y el buscador lo encuentra por persona
// ---------------------------------------------------------------------------

describe('equipos: el listado trae al responsable y se busca por persona', () => {
  const suite = ambito('responsable');
  let admin: UsuarioDePrueba;
  let sede: string;
  let persona: string;
  const creados: string[] = [];
  let c: Cliente;
  /** Un nombre que no puede salir por casualidad en otra fila de la base. */
  const nombre = `${suite.prefijo}Zuleima Prueba`;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    sede = await primeraSede();
    persona = await crearEmpleado(nombre);
    c = nuevo();
    await c.entrar(admin.email, admin.password);
  });

  after(async () => {
    await borrarEquipos(creados);
    await borrarEmpleados([persona]);
    await suite.limpiar();
  });

  const crear = async (sufijo: string) => {
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}${sufijo}`,
      serial: `SN-${suite.prefijo}${sufijo}`,
      estado: 'Disponible',
      sede_id: sede,
    });
    assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
    const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);
    return id;
  };

  type Fila = { id: string; responsable_nombre: string | null };
  const buscar = async (q: string) => {
    const p = await c.get(`/api/equipos?q=${encodeURIComponent(q)}`);
    assert.equal(p.estado, 200, JSON.stringify(p.cuerpo));
    return (p.cuerpo as { filas: Fila[] }).filas;
  };

  it('un equipo asignado trae el nombre; uno libre, null', async () => {
    const asignado = await crear('ASIG');
    const libre = await crear('LIBRE');
    const r = await c.post(`/api/equipos/${asignado}/asignar`, { empleado_id: persona });
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));

    const filas = await buscar(suite.prefijo);
    assert.equal(filas.find((f) => f.id === asignado)?.responsable_nombre, nombre);
    assert.equal(filas.find((f) => f.id === libre)?.responsable_nombre, null);
  });

  it('buscar por el nombre de la persona encuentra su equipo, y solo el suyo', async () => {
    // Una parte del nombre, en minúsculas: así se busca de verdad.
    const filas = await buscar('zuleima prueba');
    const ids = filas.map((f) => f.id);
    assert.ok(ids.includes(creados[0]), 'no encontró el equipo de la persona');
    assert.ok(!ids.includes(creados[1]), 'trajo un equipo que no es suyo');
  });
});

// ---------------------------------------------------------------------------
// Cerrar un motivo en todo su bloque
// ---------------------------------------------------------------------------

describe('bandeja: un motivo se cierra en todo su bloque', () => {
  const suite = ambito('bloque');
  let admin: UsuarioDePrueba;
  let tecnico: UsuarioDePrueba;
  let sede: string;
  const creados: string[] = [];
  let c: Cliente;

  /** Suficientes para que «en bloque» signifique algo y no sea un cierre suelto. */
  const CUANTOS = 6;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    tecnico = await suite.crearUsuario({ sufijo: 'tec', rol: 'tecnico' });
    sede = await primeraSede();
    c = nuevo();
    await c.entrar(admin.email, admin.password);
  });

  after(async () => {
    await borrarEquipos(creados);
    await suite.limpiar();
  });

  async function equipoMarcado(etiqueta: string, motivos: string[], serial?: string) {
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}${etiqueta}`,
      serial: serial ?? `SN-${suite.prefijo}${etiqueta}`,
      estado: 'Disponible',
      sede_id: sede,
    });
    const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);
    // Sin motivos NO se marca: `marcarEquipo([])` pondría la marca sin ninguna
    // fila que la justifique, que es lo que el CONSTRAINT TRIGGER de la 0006
    // impide. Este equipo existe para ocupar el serial, no para estar marcado.
    if (motivos.length > 0) await marcarEquipo(id, motivos);
    return id;
  }

  it('un técnico no puede cerrar un bloque entero', async () => {
    const otro = nuevo();
    await otro.entrar(tecnico.email, tecnico.password);
    const r = await otro.post('/api/equipos/revision/cerrar-en-bloque', {
      motivo: 'LICENCIA_OK',
    });
    // El permiso es proporcional al alcance: cerrar uno es `autenticado`,
    // cerrar cientos de una vez no.
    assert.equal(r.estado, 403, JSON.stringify(r.cuerpo));
  });

  it('cierra el bloque completo y deja constancia en las notas', async () => {
    const ids: string[] = [];
    for (let i = 0; i < CUANTOS; i++) {
      ids.push(await equipoMarcado(`B${i}`, ['LICENCIA_OK']));
    }

    // Una fila con DOS motivos: cerrar uno no debe bajarle la marca, porque el
    // otro sigue pendiente. Sin este caso, un cierre en bloque que desmarcara
    // todo lo tocado pasaría igual.
    const conDos = await equipoMarcado('BDOS', ['LICENCIA_OK', 'SIN_SERIAL']);

    const NOTA = 'Licencia verificada como correcta el 2026-09-22 por Johan';
    const r = await c.post('/api/equipos/revision/cerrar-en-bloque', {
      motivo: 'LICENCIA_OK',
      nota: NOTA,
    });
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));

    const res = r.cuerpo as {
      cerrados: number;
      fallidos: { equipo_id: string; problema: string | null }[];
    };
    assert.equal(res.fallidos.length, 0, JSON.stringify(res.fallidos));
    // `>=` y no `===`: la base de tests es compartida y otra suite puede
    // haber dejado filas con este motivo. Lo que se afirma es que las nuestras
    // entraron, y eso se comprueba fila a fila abajo.
    assert.ok(res.cerrados >= CUANTOS + 1, `cerró ${res.cerrados}`);

    for (const id of ids) {
      const eq_ = (await c.get(`/api/equipos/${id}`)).cuerpo as {
        equipo: { motivos_revision: string[]; requiere_revision: boolean; notas: string | null };
      };
      assert.deepEqual(eq_.equipo.motivos_revision, [], 'quedó un motivo sin cerrar');
      // Cerrar el último motivo baja la marca: son el mismo hecho, y lo dice el
      // CONSTRAINT TRIGGER de la 0006.
      assert.equal(eq_.equipo.requiere_revision, false);
      // La constancia: un NULL sin más y un NULL con constancia de que se
      // revisó se leen igual dentro de un año, y no son lo mismo.
      assert.match(eq_.equipo.notas ?? '', /Licencia verificada como correcta/);
      // Y el tipo NO se inventó. Es la mitad que importa: cerrar el motivo no
      // es rellenar el dato.
      assert.equal(await licenciaTipoDe(id), null);
      // Toda escritura sobre `equipos` deja rastro (§5), también en bloque.
      assert.equal(await contarAuditoria(id, 'cerrar_motivo'), 1);
    }

    // La fila con dos motivos perdió uno y sigue marcada por el otro.
    const dos = (await c.get(`/api/equipos/${conDos}`)).cuerpo as {
      equipo: { motivos_revision: string[]; requiere_revision: boolean };
    };
    assert.deepEqual(dos.equipo.motivos_revision, ['SIN_SERIAL']);
    assert.equal(dos.equipo.requiere_revision, true);
  });

  /**
   * El caso que justifica los savepoints, y el que un cierre en bloque ingenuo
   * rompería: una fila del bloque NO puede cerrarse.
   *
   * Dos equipos comparten serial. Mientras están marcados, el índice único
   * parcial de `serial` no les aplica; al cerrar el último motivo de uno, la
   * marca baja y el índice vuelve a exigir unicidad sobre esa fila. Postgres
   * rechaza **esa**, y con una sola transacción envolvente se llevaría por
   * delante a todas las demás del bloque.
   */
  it('una fila que no se deja cerrar no tumba el resto del bloque', async () => {
    const SERIAL = `SN-${suite.prefijo}CHOQUE`;
    // ORDEN: primero el MARCADO y después el limpio.
    //
    // Al revés no se puede montar el escenario: el índice único parcial sí
    // aplica a la fila sin marca, así que crear el limpio primero hace que la
    // API rechace el segundo con un 409 y el caso no llegue a existir. Marcado
    // primero, queda fuera del índice y el limpio entra sin problema.
    const choca = await equipoMarcado('CHOCA', ['MARCADOR_EN_CAMPO_TECNICO'], SERIAL);
    await equipoMarcado('LIMPIO', [], SERIAL);
    // Y dos más con el mismo motivo que sí pueden cerrarse.
    const buenos = [
      await equipoMarcado('OK1', ['MARCADOR_EN_CAMPO_TECNICO']),
      await equipoMarcado('OK2', ['MARCADOR_EN_CAMPO_TECNICO']),
    ];

    const r = await c.post('/api/equipos/revision/cerrar-en-bloque', {
      motivo: 'MARCADOR_EN_CAMPO_TECNICO',
    });
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));

    const res = r.cuerpo as {
      cerrados: number;
      fallidos: { equipo_id: string; etiqueta: string | null; problema: string | null }[];
    };

    // La que choca viene con NOMBRE, no como un número: un recuento de fallos
    // sin nombres obliga a buscarlos a mano.
    const fallida = res.fallidos.find((f) => f.equipo_id === choca);
    assert.ok(fallida, `esperaba ${choca} entre los fallidos: ${JSON.stringify(res.fallidos)}`);
    assert.ok(fallida.problema, 'el fallo tiene que decir por qué');

    // Y las otras dos entraron. Es la propiedad de los savepoints: el rechazo
    // se queda en su fila.
    for (const id of buenos) {
      const eq_ = (await c.get(`/api/equipos/${id}`)).cuerpo as {
        equipo: { motivos_revision: string[] };
      };
      assert.deepEqual(eq_.equipo.motivos_revision, [], 'una fila buena se fue con la mala');
    }

    // La que falló sigue marcada: no se cerró en falso.
    const sigue = (await c.get(`/api/equipos/${choca}`)).cuerpo as {
      equipo: { motivos_revision: string[]; requiere_revision: boolean; notas: string | null };
    };
    assert.deepEqual(sigue.equipo.motivos_revision, ['MARCADOR_EN_CAMPO_TECNICO']);
    assert.equal(sigue.equipo.requiere_revision, true);
  });

  it('la nota no se escribe en las filas que no se pudieron cerrar', async () => {
    const SERIAL = `SN-${suite.prefijo}CHOQUE2`;
    // Mismo orden que arriba, y por lo mismo.
    const choca = await equipoMarcado('CHOCA2', ['ESTADO_NO_APLICA'], SERIAL);
    await equipoMarcado('LIMPIO2', [], SERIAL);

    const r = await c.post('/api/equipos/revision/cerrar-en-bloque', {
      motivo: 'ESTADO_NO_APLICA',
      nota: 'NOTA QUE NO DEBE QUEDAR',
    });
    assert.equal(r.estado, 200);
    assert.ok(
      (r.cuerpo as { fallidos: { equipo_id: string }[] }).fallidos.some(
        (f) => f.equipo_id === choca,
      ),
    );

    // La nota va en la misma transacción que el cierre, así que al deshacerse
    // el cierre se deshace la nota. Sin esto, una fila seguiría marcada Y con
    // una constancia diciendo que se revisó y se resolvió.
    const eq_ = (await c.get(`/api/equipos/${choca}`)).cuerpo as {
      equipo: { notas: string | null };
    };
    assert.doesNotMatch(eq_.equipo.notas ?? '', /NOTA QUE NO DEBE QUEDAR/);
  });

  it('un motivo que no existe es 400, no un bloque vacío en silencio', async () => {
    const r = await c.post('/api/equipos/revision/cerrar-en-bloque', {
      motivo: 'MOTIVO_INVENTADO',
    });
    assert.equal(r.estado, 400, JSON.stringify(r.cuerpo));
  });
});

// ---------------------------------------------------------------------------
// D44 — los equipos que no se asignan a nadie
// ---------------------------------------------------------------------------

describe('infraestructura: un switch no se le entrega a nadie', () => {
  const suite = ambito('infra');
  let admin: UsuarioDePrueba;
  let sede: string;
  let empleado: string;
  const creados: string[] = [];
  let c: Cliente;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    sede = await primeraSede();
    empleado = await crearEmpleado(`${suite.prefijo}titular`, 'RIWI');
    c = nuevo();
    await c.entrar(admin.email, admin.password);
  });

  after(async () => {
    await borrarEquipos(creados);
    await borrarEmpleados([empleado]);
    await suite.limpiar();
  });

  /** Un equipo normal, que después se marca como infraestructura. */
  async function equipoInfra(etiqueta: string) {
    const r = await c.post('/api/equipos', {
      categoria: 'Otro',
      etiqueta: `${suite.prefijo}${etiqueta}`,
      serial: `SN-${suite.prefijo}${etiqueta}`,
      estado: 'Disponible',
      sede_id: sede,
    });
    const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);
    await marcarNoAsignable(id);
    return id;
  }

  /**
   * Las tres operaciones que ponen a alguien detrás del equipo.
   *
   * Se prueban las tres y no una: la regla vive en un CAMPO de la tabla de
   * transiciones, y un campo mal puesto en una sola de ellas dejaría esa
   * abierta sin que las otras lo delataran.
   */
  for (const [op, cuerpo] of [
    ['asignar', { empleado_id: null as string | null }],
    ['reservar', {}],
    ['prestar', { prestado_a: 'BBL Labs' }],
  ] as const) {
    it(`${op} sobre infraestructura es 409, y dice por qué`, async () => {
      const id = await equipoInfra(`OP${op.slice(0, 3)}`);
      const datos = op === 'asignar' ? { empleado_id: empleado } : cuerpo;

      const r = await c.post(`/api/equipos/${id}/${op}`, datos);
      assert.equal(r.estado, 409, JSON.stringify(r.cuerpo));

      const b = r.cuerpo as { error: string; motivo?: string; puedes?: unknown };
      assert.match(b.error, /infraestructura/i);
      assert.equal(b.motivo, 'no_asignable');
      // NO ofrece alternativas: no hay ninguna que funcione mientras siga
      // marcado, y una lista de opciones que fallan manda a probar una por una.
      assert.equal(b.puedes, undefined);

      // Y sobre la base: no se movió nada.
      assert.equal(await estadoDe(id), 'Disponible');
    });
  }

  /**
   * El otro lado, y sin él lo de arriba lo pasaría un servidor que rechazara
   * TODAS las operaciones: mantenimiento sí aplica. Un switch se avería.
   */
  it('mantenimiento sí aplica a la infraestructura', async () => {
    const id = await equipoInfra('MTTO');
    const r = await c.post('/api/mantenimientos', {
      equipo_id: id,
      tipo: 'Correctivo',
      descripcion: 'El switch no enciende',
    });
    assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
    assert.equal(await estadoDe(id), 'En mantenimiento');
  });

  it('dar de baja también', async () => {
    const id = await equipoInfra('BAJA');
    const r = await c.post(`/api/equipos/${id}/baja`, { motivo: 'Fin de vida útil' });
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));
    assert.equal(await estadoDe(id), 'De baja');
  });

  /**
   * El catálogo no ofrece lo que el servidor va a rechazar.
   *
   * Es la lección del botón con 404 de la 5d: si la lista que pinta la pantalla
   * y la regla que aplica el servidor salen de sitios distintos, se separan.
   */
  it('el catálogo trae una lista aparte para los no asignables', async () => {
    const r = await c.get('/api/transiciones');
    assert.equal(r.estado, 200);
    const cat = r.cuerpo as {
      por_estado: Record<string, string[]>;
      por_estado_no_asignable: Record<string, string[]>;
      operaciones: { operacion: string; requiere_asignable: boolean }[];
    };

    // Desde Disponible, un equipo normal puede asignarse, reservarse y prestarse.
    for (const op of ['asignar', 'reservar', 'prestar']) {
      assert.ok(cat.por_estado.Disponible.includes(op), `falta ${op} en por_estado`);
      assert.ok(
        !cat.por_estado_no_asignable.Disponible.includes(op),
        `${op} no debería ofrecerse para infraestructura`,
      );
    }

    // Y lo que sí queda: no puede ser una lista vacía, o la pantalla de un
    // switch no tendría ningún botón y no se podría ni dar de baja.
    assert.ok(
      cat.por_estado_no_asignable.Disponible.length > 0,
      'un no asignable se quedó sin ninguna operación',
    );

    // El campo que lo sostiene sale a la API, que es lo que permite a la
    // pantalla explicar por qué falta un botón.
    const asignar = cat.operaciones.find((o) => o.operacion === 'asignar');
    assert.equal(asignar?.requiere_asignable, true);
    const baja = cat.operaciones.find((o) => o.operacion === 'baja');
    assert.equal(baja?.requiere_asignable, false);
  });

  /**
   * La CHECK es la que sostiene la regla, no la guarda del repositorio.
   *
   * Se comprueba marcando como infraestructura un equipo que YA está asignado:
   * ese camino no pasa por `mutar`, así que si la base no lo parara, la regla
   * se podría saltar con un PATCH.
   */
  it('no se puede marcar como infraestructura un equipo que ya está asignado', async () => {
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}YAASIG`,
      serial: `SN-${suite.prefijo}YAASIG`,
      estado: 'Disponible',
      sede_id: sede,
    });
    const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);
    assert.equal((await c.post(`/api/equipos/${id}/asignar`, { empleado_id: empleado })).estado, 200);

    await assert.rejects(
      () => marcarNoAsignable(id),
      /check|constraint|asignable/i,
      'la base tendría que haber parado esto',
    );
    assert.equal(await estadoDe(id), 'Asignado');
  });
});

// ---------------------------------------------------------------------------
// La ficha del equipo: editar sus datos y ver su historial
// ---------------------------------------------------------------------------

describe('ficha: editar los datos del equipo y leer su historial', () => {
  const suite = ambito('ficha');
  let admin: UsuarioDePrueba;
  let sede: string;
  let persona: string;
  const creados: string[] = [];
  let c: Cliente;
  const nombre = `${suite.prefijo}Persona Historial`;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    sede = await primeraSede();
    persona = await crearEmpleado(nombre);
    c = nuevo();
    await c.entrar(admin.email, admin.password);
  });

  after(async () => {
    await borrarEquipos(creados);
    await borrarEmpleados([persona]);
    await suite.limpiar();
  });

  const crear = async (sufijo: string) => {
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}${sufijo}`,
      serial: `SN-${suite.prefijo}${sufijo}`,
      marca: 'Dell',
      estado: 'Disponible',
      sede_id: sede,
    });
    assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
    const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);
    return id;
  };

  it('los campos del formulario se guardan, y la auditoría lleva solo lo que cambió', async () => {
    const id = await crear('EDIT');
    const cambios = {
      empresa: 'Emerald Fire',
      licencia_tipo: 'OEM',
      sistema_operativo: 'Windows 11 Pro',
      serial_cargador: `CG-${suite.prefijo}`,
      tamano_pantalla: '14"',
    };
    const r = await c.patch(`/api/equipos/${id}`, cambios);
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));
    const { equipo } = r.cuerpo as { equipo: Record<string, unknown> };
    for (const [k, v] of Object.entries(cambios)) assert.equal(equipo[k], v, `no guardó ${k}`);

    const { filas } = await auditoriaDe(id, 'actualizar');
    assert.equal(filas.length, 1, 'un PATCH, una fila de auditoría');
    const despues = filas[0].despues as Record<string, unknown>;
    assert.deepEqual(Object.keys(despues).sort(), Object.keys(cambios).sort(),
      'la auditoría registró campos que no cambiaron');
    assert.ok(!('marca' in despues), 'marca no se tocó y aparece igual');
  });

  // Pasó en producción (16-dic-2026): guardar las notas dejaba la página en
  // blanco. El PATCH devolvía la fila sin `motivos_revision`, NotasEquipo la
  // pasaba tal cual a la ficha y ResolverMotivos hacía `.includes` sobre
  // undefined. La respuesta tiene que ser la misma ficha que da el GET: es lo
  // que promete el tipo del cliente (`EquipoConMotivos`).
  it('guardar devuelve la ficha completa, la misma forma que leerla', async () => {
    const id = await crear('FORMA');
    const r = await c.patch(`/api/equipos/${id}`, { notas: 'nota de prueba' });
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));
    const guardado = (r.cuerpo as { equipo: Record<string, unknown> }).equipo;
    assert.ok(Array.isArray(guardado.motivos_revision), 'el PATCH no trae motivos_revision');

    const leido = ((await c.get(`/api/equipos/${id}`)).cuerpo as { equipo: Record<string, unknown> }).equipo;
    assert.deepEqual(Object.keys(guardado).sort(), Object.keys(leido).sort(),
      'el PATCH y el GET no devuelven la misma ficha');
    assert.equal(guardado.notas, 'nota de prueba');
  });

  it('el historial lista el movimiento con los nombres, lo más reciente arriba', async () => {
    const id = await crear('HIST');
    const asignar = await c.post(`/api/equipos/${id}/asignar`, { empleado_id: persona });
    assert.equal(asignar.estado, 200, JSON.stringify(asignar.cuerpo));

    const r = await c.get(`/api/equipos/${id}/historial`);
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));
    const { movimientos } = r.cuerpo as {
      movimientos: { tipo: string; empleado_destino: string | null; usuario: string | null }[];
    };
    assert.ok(movimientos.length >= 2, 'faltan el alta o la asignación');
    assert.equal(movimientos[0].tipo, 'Asignación', 'lo más reciente no va primero');
    assert.equal(movimientos[0].empleado_destino, nombre, 'el historial no trae el nombre');
    assert.ok(movimientos[0].usuario, 'no dice quién lo registró');
  });
});

// ---------------------------------------------------------------------------
// 0024: centros de entrenamiento y el conjunto de cada puesto
// ---------------------------------------------------------------------------

describe('CE: el conjunto del puesto, el filtro y la búsqueda por sala', () => {
  const suite = ambito('ce');
  let admin: UsuarioDePrueba;
  let sede: string;
  const creados: string[] = [];
  let c: Cliente;
  let torre: string;
  let pantalla: string;
  let suelto: string;
  const sala = `${suite.prefijo}SALA`;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    sede = await primeraSede();
    c = nuevo();
    await c.entrar(admin.email, admin.password);
    const crear = async (sufijo: string, categoria: string) => {
      const r = await c.post('/api/equipos', {
        categoria,
        etiqueta: `${suite.prefijo}${sufijo}`,
        serial: `SN-${suite.prefijo}${sufijo}`,
        estado: 'Disponible',
        sede_id: sede,
      });
      assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
      const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
      creados.push(id);
      return id;
    };
    torre = await crear('TORRE', 'Desktop');
    pantalla = await crear('PANT', 'Monitor');
    suelto = await crear('SUELTO', 'Portátil');
    await ligarPuestoCe(torre, pantalla, sala);
  });

  after(async () => {
    // La parte primero: la torre no se borra mientras tenga partes (RESTRICT).
    await borrarEquipos([pantalla]);
    await borrarEquipos(creados.filter((id) => id !== pantalla));
    await suite.limpiar();
  });

  type Conjunto = { principal: { id: string } | null; partes: { id: string }[] };

  it('el computador lista sus partes, y la parte dice a quién pertenece', async () => {
    const deTorre = await c.get(`/api/equipos/${torre}/conjunto`);
    assert.equal(deTorre.estado, 200, JSON.stringify(deTorre.cuerpo));
    const t = deTorre.cuerpo as Conjunto;
    assert.equal(t.principal, null);
    assert.deepEqual(t.partes.map((p) => p.id), [pantalla]);

    const deParte = (await c.get(`/api/equipos/${pantalla}/conjunto`)).cuerpo as Conjunto;
    assert.equal(deParte.principal?.id, torre);
    assert.equal(deParte.partes.length, 0);

    // Y uno sin conjunto no tiene ni lo uno ni lo otro.
    const solo = (await c.get(`/api/equipos/${suelto}/conjunto`)).cuerpo as Conjunto;
    assert.equal(solo.principal, null);
    assert.equal(solo.partes.length, 0);
  });

  it('el filtro de CE trae los del puesto y no el suelto', async () => {
    const r = await c.get(`/api/equipos?ce=true&q=${encodeURIComponent(suite.prefijo)}`);
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));
    const ids = (r.cuerpo as { filas: { id: string }[] }).filas.map((f) => f.id).sort();
    assert.deepEqual(ids, [torre, pantalla].sort());
  });

  it('buscar por el nombre de la sala encuentra el puesto', async () => {
    // Entre los de sala (ce=true): las salas van aparte del staff (D53).
    const r = await c.get(`/api/equipos?ce=true&q=${encodeURIComponent(sala)}`);
    const ids = (r.cuerpo as { filas: { id: string }[] }).filas.map((f) => f.id);
    assert.ok(ids.includes(torre) && ids.includes(pantalla), 'no encontró el puesto por su sala');
    assert.ok(!ids.includes(suelto), 'trajo un equipo de otra sala');
  });

  // D53, escrito desde el pedido: «los equipos de salas de entrenamiento deben
  // ir aparte, no se deben mezclar en ninguna zona del inventario».
  it('la lista general (sin ce) es del staff: no trae equipos de sala', async () => {
    const r = await c.get(`/api/equipos?q=${encodeURIComponent(sala)}`);
    const ids = (r.cuerpo as { filas: { id: string }[] }).filas.map((f) => f.id);
    assert.ok(!ids.includes(torre) && !ids.includes(pantalla), 'la lista del staff trajo un puesto de sala');
    // Y `todos` sí los trae, para quien elige entre cualquier equipo.
    const t = await c.get(`/api/equipos?ce=todos&q=${encodeURIComponent(sala)}`);
    const todos = (t.cuerpo as { filas: { id: string }[] }).filas.map((f) => f.id);
    assert.ok(todos.includes(torre), 'ce=todos debía traer también los de sala');
  });
});

// ---------------------------------------------------------------------------
// 0026: formulario por tipo. El IMEI y el equipo de mesa con sus accesorios.
// ---------------------------------------------------------------------------
//
// Escritos desde la decisión, no desde el código: IMEI solo en celulares y
// tablets, 15 dígitos, único; un equipo de mesa se registra con su pantalla,
// teclado y mouse como equipos propios ligados a él, todo o nada.

describe('alta por tipo: IMEI y equipo de mesa con accesorios (0026)', () => {
  const suite = ambito('tipos');
  let admin: UsuarioDePrueba;
  let sede: string;
  let persona: string;
  const creados: string[] = [];
  let c: Cliente;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    sede = await primeraSede();
    persona = await crearEmpleado(`${suite.prefijo}Persona Mesa`);
    c = nuevo();
    await c.entrar(admin.email, admin.password);
  });

  after(async () => {
    await borrarEquipos(creados);
    await borrarEmpleados([persona]);
    await suite.limpiar();
  });

  /** IMEI sintético y distinto en cada corrida: la base de tests acumula si una limpieza falla. */
  const imei = () =>
    `99${String(Date.now()).slice(-10)}${String(Math.floor(Math.random() * 900) + 100)}`;

  it('un celular guarda su IMEI, solo los dígitos aunque llegue partido', async () => {
    const limpio = imei();
    const partido = `${limpio.slice(0, 2)} ${limpio.slice(2, 8)}-${limpio.slice(8)}`;
    const r = await c.post('/api/equipos', {
      categoria: 'Celular',
      etiqueta: `${suite.prefijo}CEL1`,
      imei: partido,
      estado: 'Disponible',
    });
    assert.equal(r.estado, 201);
    const { equipo } = r.cuerpo as { equipo: { id: string; imei: string } };
    creados.push(equipo.id);
    assert.equal(equipo.imei, limpio);
  });

  it('una tablet es una categoría y puede ir sin IMEI (solo wifi)', async () => {
    const r = await c.post('/api/equipos', {
      categoria: 'Tablet',
      etiqueta: `${suite.prefijo}TAB1`,
      estado: 'Disponible',
    });
    assert.equal(r.estado, 201);
    creados.push((r.cuerpo as { equipo: { id: string } }).equipo.id);
  });

  it('un IMEI que no son 15 dígitos es 400 y no entra', async () => {
    const etiqueta = `${suite.prefijo}CEL-MAL`;
    const r = await c.post('/api/equipos', {
      categoria: 'Celular',
      etiqueta,
      imei: '12345',
      estado: 'Disponible',
    });
    assert.equal(r.estado, 400);
    assert.equal(await contarEquiposConEtiqueta(etiqueta), 0);
  });

  it('un portátil con IMEI es 409 con la regla dicha en español', async () => {
    const etiqueta = `${suite.prefijo}PORT-IMEI`;
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta,
      imei: imei(),
      estado: 'Disponible',
    });
    assert.equal(r.estado, 409);
    assert.match(JSON.stringify(r.cuerpo), /celulares y las tablets/);
    assert.equal(await contarEquiposConEtiqueta(etiqueta), 0);
  });

  it('un IMEI repetido es 409 y nombra el IMEI', async () => {
    const repetido = imei();
    const a = await c.post('/api/equipos', {
      categoria: 'Celular',
      etiqueta: `${suite.prefijo}CEL-A`,
      imei: repetido,
      estado: 'Disponible',
    });
    assert.equal(a.estado, 201);
    creados.push((a.cuerpo as { equipo: { id: string } }).equipo.id);

    const b = await c.post('/api/equipos', {
      categoria: 'Celular',
      etiqueta: `${suite.prefijo}CEL-B`,
      imei: repetido,
      estado: 'Disponible',
    });
    assert.equal(b.estado, 409);
    assert.match(JSON.stringify(b.cuerpo), /IMEI/);
    assert.equal(await contarEquiposConEtiqueta(`${suite.prefijo}CEL-B`), 0);
  });

  it('el equipo de mesa entra con sus accesorios ligados, cada uno con su Alta y su responsable', async () => {
    const r = await c.post('/api/equipos', {
      categoria: 'Desktop',
      etiqueta: `${suite.prefijo}MESA1`,
      estado: 'Asignado',
      empleado_id: persona,
      sede_id: sede,
      empresa: 'RIWI',
      accesorios: [
        { categoria: 'Monitor', etiqueta: `${suite.prefijo}MESA1-MON`, marca: 'Dell' },
        { categoria: 'Teclado', serial: `SN-${suite.prefijo}MESA1-TEC` },
        { categoria: 'Mouse', serial: `SN-${suite.prefijo}MESA1-MOU` },
      ],
    });
    assert.equal(r.estado, 201);
    const mesa = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(mesa);

    const conj = await c.get(`/api/equipos/${mesa}/conjunto`);
    const partes = (conj.cuerpo as { partes: { id: string; categoria: string }[] }).partes;
    creados.push(...partes.map((p) => p.id));
    assert.deepEqual(partes.map((p) => p.categoria).sort(), ['Monitor', 'Mouse', 'Teclado']);

    for (const p of partes) {
      const ficha = (await c.get(`/api/equipos/${p.id}`)).cuerpo as {
        equipo: { estado: string; empleado_id: string; sede_id: string; empresa: string };
      };
      assert.equal(ficha.equipo.estado, 'Asignado');
      assert.equal(ficha.equipo.empleado_id, persona, 'el accesorio va con quien tiene el equipo');
      assert.equal(ficha.equipo.sede_id, sede);
      assert.equal(ficha.equipo.empresa, 'RIWI');
      const movs = await movimientosDe(p.id);
      assert.equal(movs.length, 1);
      assert.equal(movs[0].tipo, 'Alta');
    }
  });

  it('si un accesorio choca, no entra nada: ni el equipo de mesa ni los otros', async () => {
    const ocupado = `SN-${suite.prefijo}OCUPADO`;
    const previo = await c.post('/api/equipos', {
      categoria: 'Mouse',
      serial: ocupado,
      estado: 'Disponible',
    });
    assert.equal(previo.estado, 201);
    creados.push((previo.cuerpo as { equipo: { id: string } }).equipo.id);

    const etiqueta = `${suite.prefijo}MESA2`;
    const r = await c.post('/api/equipos', {
      categoria: 'Desktop',
      etiqueta,
      estado: 'Disponible',
      accesorios: [
        { categoria: 'Monitor', etiqueta: `${suite.prefijo}MESA2-MON` },
        { categoria: 'Mouse', serial: ocupado },
      ],
    });
    assert.equal(r.estado, 409);
    assert.equal(await contarEquiposConEtiqueta(etiqueta), 0, 'quedó el equipo de mesa a medias');
    assert.equal(await contarEquiposConEtiqueta(`${suite.prefijo}MESA2-MON`), 0, 'quedó el monitor');
  });

  it('un accesorio sin serial ni etiqueta es 400', async () => {
    const etiqueta = `${suite.prefijo}MESA3`;
    const r = await c.post('/api/equipos', {
      categoria: 'Desktop',
      etiqueta,
      estado: 'Disponible',
      accesorios: [{ categoria: 'Teclado', marca: 'Logitech' }],
    });
    assert.equal(r.estado, 400);
    assert.equal(await contarEquiposConEtiqueta(etiqueta), 0);
  });

  it('solo un equipo de mesa lleva accesorios', async () => {
    const etiqueta = `${suite.prefijo}PORT-ACC`;
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta,
      estado: 'Disponible',
      accesorios: [{ categoria: 'Mouse', serial: `SN-${suite.prefijo}PORT-ACC-M` }],
    });
    assert.equal(r.estado, 400);
    assert.equal(await contarEquiposConEtiqueta(etiqueta), 0);
  });

  it('editar: el IMEI se corrige por PATCH y un mouse no puede recibirlo', async () => {
    const r = await c.post('/api/equipos', {
      categoria: 'Celular',
      etiqueta: `${suite.prefijo}CEL-ED`,
      estado: 'Disponible',
    });
    const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);
    const nuevoImei = imei();
    const ok = await c.patch(`/api/equipos/${id}`, { imei: nuevoImei });
    assert.equal(ok.estado, 200);
    assert.equal((ok.cuerpo as { equipo: { imei: string } }).equipo.imei, nuevoImei);

    const malo = await c.patch(`/api/equipos/${id}`, { categoria: 'Mouse' });
    assert.equal(malo.estado, 409, 'cambiar de categoría no deja un IMEI en un mouse');
  });
});

// ---------------------------------------------------------------------------
// Salas de entrenamiento: puestos agrupados por sala (0027)
// ---------------------------------------------------------------------------
//
// Escrito desde la decisión: un puesto de mesa está completo con pantalla,
// teclado y mouse; el mouse cuenta igual si es un equipo ligado o si el
// computador dice que lo trae sin serial. Un portátil está completo solo.

describe('salas de entrenamiento: puestos y completos (0027)', () => {
  const suite = ambito('salas');
  let admin: UsuarioDePrueba;
  let sede: string;
  const creados: string[] = [];
  let c: Cliente;
  const sala = `${suite.prefijo}SALA`;

  type Resumen = { sede_id: string | null; sala: string | null; puestos: number; completos: number };
  type Puesto = {
    id: string;
    categoria: string;
    mouse_sin_serial: boolean;
    completo: boolean;
    partes: { id: string; categoria: string }[];
  };

  const puesto = async (etq: string, extra: Record<string, unknown>) => {
    const r = await c.post('/api/equipos', {
      categoria: 'Desktop',
      etiqueta: `${suite.prefijo}${etq}`,
      estado: 'Disponible',
      sede_id: sede,
      centro_entrenamiento: true,
      ubicacion_detalle: sala,
      ...extra,
    });
    assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
    const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);
    return id;
  };

  let conMouseSinSerial: string;
  let conMouseLigado: string;
  let sinTeclado: string;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    sede = await primeraSede();
    c = nuevo();
    await c.entrar(admin.email, admin.password);

    conMouseSinSerial = await puesto('P1', {
      mouse_sin_serial: true,
      accesorios: [
        { categoria: 'Monitor', etiqueta: `${suite.prefijo}P1-MON` },
        { categoria: 'Teclado', etiqueta: `${suite.prefijo}P1-TEC` },
      ],
    });
    conMouseLigado = await puesto('P2', {
      accesorios: [
        { categoria: 'Monitor', etiqueta: `${suite.prefijo}P2-MON` },
        { categoria: 'Teclado', etiqueta: `${suite.prefijo}P2-TEC` },
        { categoria: 'Mouse', serial: `SN-${suite.prefijo}P2-MOU` },
      ],
    });
    sinTeclado = await puesto('P3', {
      mouse_sin_serial: true,
      accesorios: [{ categoria: 'Monitor', etiqueta: `${suite.prefijo}P3-MON` }],
    });
    await puesto('P4', { categoria: 'Portátil' });
  });

  after(async () => {
    const r = await c.get(`/api/salas/puestos?sede_id=${sede}&sala=${encodeURIComponent(sala)}`);
    const partes = ((r.cuerpo as { puestos?: Puesto[] }).puestos ?? []).flatMap((p) =>
      p.partes.map((x) => x.id),
    );
    await borrarEquipos([...partes, ...creados]);
    await suite.limpiar();
  });

  it('la tarjeta cuenta los puestos que cuenta SQL, y los completos según la regla', async () => {
    const r = await c.get('/api/salas');
    assert.equal(r.estado, 200);
    const tarjeta = (r.cuerpo as { salas: Resumen[] }).salas.find(
      (s) => s.sala === sala && s.sede_id === sede,
    );
    assert.ok(tarjeta, 'la sala no salió en /api/salas');
    // Contra SQL, no contra la API: un número puede cuadrar por accidente.
    assert.equal(tarjeta.puestos, await puestosEnSalaSql(sala));
    assert.equal(tarjeta.puestos, 4);
    // P1 (mouse sin serial), P2 (mouse ligado) y P4 (portátil); P3 no tiene teclado.
    assert.equal(tarjeta.completos, 3);
  });

  it('la lista dice lo mismo que la tarjeta, puesto por puesto', async () => {
    const r = await c.get(`/api/salas/puestos?sede_id=${sede}&sala=${encodeURIComponent(sala)}`);
    assert.equal(r.estado, 200);
    const puestos = (r.cuerpo as { puestos: Puesto[] }).puestos;
    assert.equal(puestos.length, 4, 'las partes no son puestos');
    const de = (id: string) => puestos.find((p) => p.id === id)!;
    assert.equal(de(conMouseSinSerial).completo, true, 'el mouse sin serial cuenta como mouse');
    assert.equal(de(conMouseSinSerial).mouse_sin_serial, true);
    assert.equal(de(conMouseLigado).completo, true);
    assert.equal(de(conMouseLigado).partes.length, 3);
    assert.equal(de(sinTeclado).completo, false, 'sin teclado no está completo');
    assert.equal(puestos.filter((p) => p.completo).length, 3);
  });

  it('las partes quedan en la misma sala que su computador', async () => {
    const conj = await c.get(`/api/equipos/${conMouseLigado}/conjunto`);
    for (const p of (conj.cuerpo as { partes: { id: string }[] }).partes) {
      const f = (await c.get(`/api/equipos/${p.id}`)).cuerpo as {
        equipo: { centro_entrenamiento: boolean; ubicacion_detalle: string | null };
      };
      assert.equal(f.equipo.centro_entrenamiento, true);
      assert.equal(f.equipo.ubicacion_detalle, sala);
    }
  });

  it('un equipo de sala sin el nombre de la sala es 400 y no entra', async () => {
    const etiqueta = `${suite.prefijo}SIN-SALA`;
    const r = await c.post('/api/equipos', {
      categoria: 'Desktop',
      etiqueta,
      estado: 'Disponible',
      centro_entrenamiento: true,
    });
    assert.equal(r.estado, 400);
    assert.equal(await contarEquiposConEtiqueta(etiqueta), 0);
  });

  it('«trae mouse sin serial» en un portátil es 409 y no entra', async () => {
    const etiqueta = `${suite.prefijo}PORT-MOUSE`;
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta,
      estado: 'Disponible',
      mouse_sin_serial: true,
    });
    assert.equal(r.estado, 409);
    assert.equal(await contarEquiposConEtiqueta(etiqueta), 0);
  });

  it('marcar el mouse sin serial por edición completa el puesto', async () => {
    const id = await puesto('P5', {
      accesorios: [
        { categoria: 'Monitor', etiqueta: `${suite.prefijo}P5-MON` },
        { categoria: 'Teclado', etiqueta: `${suite.prefijo}P5-TEC` },
      ],
    });
    const lista = async () =>
      ((await c.get(`/api/salas/puestos?sede_id=${sede}&sala=${encodeURIComponent(sala)}`))
        .cuerpo as { puestos: Puesto[] }).puestos.find((p) => p.id === id)!;
    assert.equal((await lista()).completo, false, 'sin mouse no está completo');
    const r = await c.patch(`/api/equipos/${id}`, { mouse_sin_serial: true });
    assert.equal(r.estado, 200);
    assert.equal((await lista()).completo, true);
  });
});

// ---------------------------------------------------------------------------
// Remotos: el equipo asignado va donde vive la persona, y la sigue
// ---------------------------------------------------------------------------
//
// Escrito desde la decisión del usuario: «el equipo que se le asigne debe
// atarse a esa ubicación» y, ante un cambio de sede, «que lo sigan».

describe('remotos: el equipo sigue a su responsable', () => {
  const suite = ambito('remotos');
  let admin: UsuarioDePrueba;
  let oficina: string;
  let remoto: string;
  let persona: string;
  let otra: string;
  const creados: string[] = [];
  let c: Cliente;

  const nuevoEquipo = async (etq: string) => {
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}${etq}`,
      estado: 'Disponible',
      sede_id: oficina,
    });
    assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
    const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);
    return id;
  };

  const aRemoto = (id: string, ciudad: string) =>
    c.patch(`/api/empleados/${id}`, {
      sede_id: remoto,
      pais: 'Colombia',
      departamento: 'Atlántico',
      ciudad,
      direccion: 'Calle Ficticia 1',
    });

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    oficina = await primeraSede();
    remoto = await sedePorNombre('Remoto');
    c = nuevo();
    await c.entrar(admin.email, admin.password);
    persona = await crearEmpleado(`${suite.prefijo}Persona Remota`);
    otra = await crearEmpleado(`${suite.prefijo}Otra Remota`);
    assert.equal((await aRemoto(persona, 'Barranquilla')).estado, 200);
    assert.equal((await aRemoto(otra, 'Soledad')).estado, 200);
  });

  after(async () => {
    await borrarEquipos(creados);
    await borrarEmpleados([persona, otra]);
    await suite.limpiar();
  });

  it('asignar a un remoto lleva el equipo a Remoto, con un traslado confirmado', async () => {
    const id = await nuevoEquipo('R1');
    const r = await c.post(`/api/equipos/${id}/asignar`, { empleado_id: persona });
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));
    assert.equal(await sedeDe(id), remoto);
    const movs = await movimientosDe(id);
    const t = movs.find((m) => m.tipo === 'Traslado');
    assert.ok(t, 'no quedó el traslado en el historial');
    assert.equal(t.sede_destino_id, remoto);
    assert.equal(await trasladoAbiertoDe(id), null, 'el traslado nace confirmado');
  });

  it('asignar a alguien de oficina no mueve el equipo (el otro lado)', async () => {
    const id = await nuevoEquipo('R-OFI');
    const deOficina = await crearEmpleado(`${suite.prefijo}Persona Oficina`);
    try {
      const r = await c.post(`/api/equipos/${id}/asignar`, { empleado_id: deOficina });
      assert.equal(r.estado, 200);
      assert.equal(await sedeDe(id), oficina);
      assert.ok(!(await movimientosDe(id)).some((m) => m.tipo === 'Traslado'));
      await c.post(`/api/equipos/${id}/devolver`, {});
    } finally {
      await borrarEquipos([id]);
      creados.splice(creados.indexOf(id), 1);
      await borrarEmpleados([deOficina]);
    }
  });

  it('el listado y la ficha dicen dónde vive el responsable', async () => {
    const id = await nuevoEquipo('R2');
    await c.post(`/api/equipos/${id}/asignar`, { empleado_id: persona });
    const f = (await c.get(`/api/equipos/${id}`)).cuerpo as {
      equipo: { responsable_residencia: string | null };
    };
    assert.match(f.equipo.responsable_residencia ?? '', /Barranquilla.*Calle Ficticia 1/);
  });

  it('devolver lo de un remoto sin decir a qué sede regresa es 400 y no cambia nada', async () => {
    const id = await nuevoEquipo('R3');
    await c.post(`/api/equipos/${id}/asignar`, { empleado_id: persona });
    const r = await c.post(`/api/equipos/${id}/devolver`, {});
    assert.equal(r.estado, 400);
    assert.equal(await estadoDe(id), 'Asignado');
    assert.equal(await sedeDe(id), remoto);
  });

  it('devolver con sede deja el equipo viajando hacia ella, y llega al confirmar', async () => {
    const id = await nuevoEquipo('R4');
    await c.post(`/api/equipos/${id}/asignar`, { empleado_id: persona });
    const r = await c.post(`/api/equipos/${id}/devolver`, { sede_destino_id: oficina });
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));
    assert.equal(await estadoDe(id), 'Disponible');
    assert.equal(await sedeDe(id), remoto, 'sigue en Remoto hasta que llegue');
    const abierto = await trasladoAbiertoDe(id);
    assert.ok(abierto, 'no abrió el traslado de regreso');
    assert.equal(abierto.sede_destino_id, oficina);
    const ok = await c.post(`/api/movimientos/${abierto.id}/confirmar`, {});
    assert.equal(ok.estado, 200, JSON.stringify(ok.cuerpo));
    assert.equal(await sedeDe(id), oficina);
  });

  it('reasignar de un remoto a otro no pide sede: pasa de mano en mano', async () => {
    const id = await nuevoEquipo('R5');
    await c.post(`/api/equipos/${id}/asignar`, { empleado_id: persona });
    const r = await c.post(`/api/equipos/${id}/reasignar`, { empleado_id: otra });
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));
    assert.equal(await sedeDe(id), remoto);
    assert.equal(await trasladoAbiertoDe(id), null);
  });

  it('si la persona pasa a una oficina, sus equipos van con ella', async () => {
    const id = await nuevoEquipo('R6');
    await c.post(`/api/equipos/${id}/asignar`, { empleado_id: otra });
    assert.equal(await sedeDe(id), remoto);
    const r = await c.patch(`/api/empleados/${otra}`, { sede_id: oficina });
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));
    assert.equal(await sedeDe(id), oficina);
    const ultimo = (await movimientosDe(id)).filter((m) => m.tipo === 'Traslado').at(-1);
    assert.equal(ultimo?.sede_destino_id, oficina);
    // Y de vuelta a Remoto, para el resto de la suite.
    assert.equal((await aRemoto(otra, 'Soledad')).estado, 200);
    assert.equal(await sedeDe(id), remoto);
  });

  it('si un equipo suyo está viajando, el cambio de sede es 409 y no cambia nada', async () => {
    const id = await nuevoEquipo('R7');
    await c.post(`/api/equipos/${id}/asignar`, { empleado_id: persona });
    // Un traslado abierto a mano, desde la ficha del equipo.
    const t = await c.post(`/api/equipos/${id}/trasladar`, { sede_destino_id: oficina });
    assert.equal(t.estado, 200, JSON.stringify(t.cuerpo));
    const r = await c.patch(`/api/empleados/${persona}`, { sede_id: oficina });
    assert.equal(r.estado, 409);
    const ficha = (await c.get(`/api/empleados/${persona}`)).cuerpo as {
      empleado: { sede_id: string };
    };
    assert.equal(ficha.empleado.sede_id, remoto, 'la ficha no cambió');
    // Se cierra el traslado para que no ensucie a las demás pruebas.
    const abierto = await trasladoAbiertoDe(id);
    if (abierto) await c.post(`/api/movimientos/${abierto.id}/confirmar`, {});
  });
});

// ---------------------------------------------------------------------------
// «N/A» como serial: se repite, porque no es un serial (marcadores.ts)
// ---------------------------------------------------------------------------
//
// Escrito desde la decisión del usuario: «el serial N/A sí se puede repetir»,
// guardándolo como sin serial. Por los dos lados: los marcadores se repiten,
// un serial real repetido sigue rechazándose.

describe('serial «N/A»: es sin serial, y por eso se repite', () => {
  const suite = ambito('na');
  let admin: UsuarioDePrueba;
  const creados: string[] = [];
  let c: Cliente;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    c = nuevo();
    await c.entrar(admin.email, admin.password);
  });

  after(async () => {
    await borrarEquipos(creados);
    await suite.limpiar();
  });

  const alta = (etq: string, serial: string, extra: Record<string, unknown> = {}) =>
    c.post('/api/equipos', {
      categoria: 'Mouse',
      etiqueta: `${suite.prefijo}${etq}`,
      serial,
      estado: 'Disponible',
      ...extra,
    });

  it('dos equipos con serial «N/A» entran, y los dos quedan sin serial', async () => {
    for (const etq of ['NA1', 'NA2']) {
      const r = await alta(etq, 'N/A');
      assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
      const e = (r.cuerpo as { equipo: { id: string; serial: string | null } }).equipo;
      creados.push(e.id);
      assert.equal(e.serial, null);
    }
  });

  it('las otras formas de decirlo también: «No aplica», «n/a», «Sin serial», «-»', async () => {
    for (const [i, serial] of ['No aplica', 'n/a', 'Sin serial', '-', ' N/A '].entries()) {
      const r = await alta(`NAV${i}`, serial);
      assert.equal(r.estado, 201, `${serial}: ${JSON.stringify(r.cuerpo)}`);
      const e = (r.cuerpo as { equipo: { id: string; serial: string | null } }).equipo;
      creados.push(e.id);
      assert.equal(e.serial, null, `«${serial}» debía quedar sin serial`);
    }
  });

  it('un serial real repetido sigue siendo 409 (el otro lado)', async () => {
    const serial = `SN-${suite.prefijo}REAL`;
    const a = await alta('REAL1', serial);
    assert.equal(a.estado, 201);
    creados.push((a.cuerpo as { equipo: { id: string } }).equipo.id);
    const b = await alta('REAL2', serial);
    assert.equal(b.estado, 409);
    assert.equal(await contarEquiposConEtiqueta(`${suite.prefijo}REAL2`), 0);
  });

  it('editar el serial a «N/A» lo deja sin serial', async () => {
    const a = await alta('ED', `SN-${suite.prefijo}ED`);
    const id = (a.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);
    const r = await c.patch(`/api/equipos/${id}`, { serial: 'N/A' });
    assert.equal(r.estado, 200);
    assert.equal((r.cuerpo as { equipo: { serial: string | null } }).equipo.serial, null);
  });

  it('un accesorio con serial «N/A» y sin etiqueta no se puede identificar: 400', async () => {
    const etiqueta = `${suite.prefijo}MESA-NA`;
    const r = await c.post('/api/equipos', {
      categoria: 'Desktop',
      etiqueta,
      estado: 'Disponible',
      accesorios: [{ categoria: 'Teclado', serial: 'N/A' }],
    });
    assert.equal(r.estado, 400);
    assert.equal(await contarEquiposConEtiqueta(etiqueta), 0);
  });
});

// ---------------------------------------------------------------------------
// Empresas y sedes: las tarjetas cuentan lo que cuenta SQL
// ---------------------------------------------------------------------------

describe('ubicaciones: conteos por empresa y sede', () => {
  const suite = ambito('ubic');
  let admin: UsuarioDePrueba;
  let tecnico: UsuarioDePrueba;
  let sede: string;
  const creados: string[] = [];
  const sedesCreadas: string[] = [];
  let c: Cliente;

  type Conteos = {
    por_empresa: { empresa: string; sede_id: string | null; estado: string; n: number }[];
    por_sede: { sede_id: string | null; estado: string; n: number }[];
  };
  const leer = async () => (await c.get('/api/ubicaciones')).cuerpo as Conteos;
  const deEmpresa = (k: Conteos, empresa: string, sedeId: string) =>
    k.por_empresa.filter((f) => f.empresa === empresa && f.sede_id === sedeId).reduce((a, f) => a + f.n, 0);
  const deSede = (k: Conteos, sedeId: string) =>
    k.por_sede.filter((f) => f.sede_id === sedeId).reduce((a, f) => a + f.n, 0);

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    tecnico = await suite.crearUsuario({ sufijo: 'tec', rol: 'tecnico' });
    sede = await primeraSede();
    c = nuevo();
    await c.entrar(admin.email, admin.password);
  });

  after(async () => {
    await borrarEquipos(creados);
    await borrarSedes(sedesCreadas);
    await suite.limpiar();
  });

  it('los conteos cuadran con SQL, y un alta mueve la tarjeta de su empresa y de su sede', async () => {
    const antes = await leer();
    assert.equal(deEmpresa(antes, 'RIWI', sede), await equiposEmpresaSedeSql('RIWI', sede));
    assert.equal(deSede(antes, sede), await equiposEnSedeSql(sede));

    for (const [etq, empresa] of [['U1', 'RIWI'], ['U2', 'RIWI'], ['U3', 'BBL Labs']] as const) {
      const r = await c.post('/api/equipos', {
        categoria: 'Mouse',
        etiqueta: `${suite.prefijo}${etq}`,
        estado: 'Disponible',
        sede_id: sede,
        empresa,
      });
      assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
      creados.push((r.cuerpo as { equipo: { id: string } }).equipo.id);
    }

    const despues = await leer();
    assert.equal(deEmpresa(despues, 'RIWI', sede) - deEmpresa(antes, 'RIWI', sede), 2);
    assert.equal(deEmpresa(despues, 'BBL Labs', sede) - deEmpresa(antes, 'BBL Labs', sede), 1);
    // La tarjeta de sede cuenta los tres, sea de quien sea.
    assert.equal(deSede(despues, sede) - deSede(antes, sede), 3);
    assert.equal(deSede(despues, sede), await equiposEnSedeSql(sede));
  });

  // Escrito desde el pedido del usuario: «los equipos de las salas no pueden
  // entrar en el mismo campo de empresas y sedes». Por los dos lados: un
  // equipo de sala no mueve ninguna tarjeta, y el mismo equipo sin sala sí.
  it('un equipo de sala de entrenamiento no cuenta en su empresa ni en su sede', async () => {
    const antes = await leer();
    const sala = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}SALA`,
      serial: `SN-${suite.prefijo}SALA`,
      estado: 'Disponible',
      sede_id: sede,
      empresa: 'RIWI',
      centro_entrenamiento: true,
      ubicacion_detalle: `${suite.prefijo} Sala P3`,
    });
    assert.equal(sala.estado, 201, JSON.stringify(sala.cuerpo));
    creados.push((sala.cuerpo as { equipo: { id: string } }).equipo.id);

    const conSala = await leer();
    assert.equal(deEmpresa(conSala, 'RIWI', sede), deEmpresa(antes, 'RIWI', sede));
    assert.equal(deSede(conSala, sede), deSede(antes, sede));
    assert.equal(deEmpresa(conSala, 'RIWI', sede), await equiposEmpresaSedeSql('RIWI', sede));

    // La lista que abre la tarjeta (ce=false) tampoco lo enseña…
    const lista = await c.get(`/api/equipos?sede=${sede}&empresa=RIWI&ce=false&q=${suite.prefijo}SALA`);
    assert.equal(lista.estado, 200);
    assert.equal((lista.cuerpo as { total: number }).total, 0);

    // …y el otro lado: el mismo alta sin sala sí mueve las dos tarjetas.
    const staff = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}STAFF`,
      serial: `SN-${suite.prefijo}STAFF`,
      estado: 'Disponible',
      sede_id: sede,
      empresa: 'RIWI',
    });
    assert.equal(staff.estado, 201, JSON.stringify(staff.cuerpo));
    creados.push((staff.cuerpo as { equipo: { id: string } }).equipo.id);
    const conStaff = await leer();
    assert.equal(deEmpresa(conStaff, 'RIWI', sede) - deEmpresa(conSala, 'RIWI', sede), 1);
    assert.equal(deSede(conStaff, sede) - deSede(conSala, sede), 1);
  });

  it('un técnico no crea sedes: 403', async () => {
    const t = nuevo();
    await t.entrar(tecnico.email, tecnico.password);
    const r = await t.post('/api/sedes', { nombre: `${suite.prefijo}Sede Tecnico`, ciudad: 'Armenia' });
    assert.equal(r.estado, 403);
  });

  it('una sede sin ciudad es 400: sería un segundo «Remoto»', async () => {
    const r = await c.post('/api/sedes', { nombre: `${suite.prefijo}Sin Ciudad` });
    assert.equal(r.estado, 400);
  });

  it('un admin crea la sede con ciudad, y el mismo nombre otra vez es 409', async () => {
    const nombre = `${suite.prefijo}Armenia`;
    const r = await c.post('/api/sedes', { nombre, ciudad: 'Armenia' });
    assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
    sedesCreadas.push((r.cuerpo as { sede: { id: string } }).sede.id);
    const otra = await c.post('/api/sedes', { nombre, ciudad: 'Armenia' });
    assert.equal(otra.estado, 409);
  });
});

// ---------------------------------------------------------------------------
// D54: equipos y periféricos, aparte
// ---------------------------------------------------------------------------
//
// Escrito desde el pedido: «que los equipos no se concentren en un solo nombre,
// sino equipos como portátiles y desktop, y periféricos como un nombre aparte».
// Por los dos lados: cada clase trae lo suyo y no lo de la otra, y los
// conteos cuadran con SQL.

describe('equipos y periféricos: dos clases aparte (D54)', () => {
  const suite = ambito('clase');
  let admin: UsuarioDePrueba;
  const creados: string[] = [];
  let c: Cliente;
  let portatil: string;
  let mouse: string;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    c = nuevo();
    await c.entrar(admin.email, admin.password);
    for (const [etq, categoria] of [['PC', 'Portátil'], ['MS', 'Mouse']] as const) {
      const r = await c.post('/api/equipos', {
        categoria,
        etiqueta: `${suite.prefijo}${etq}`,
        serial: `SN-${suite.prefijo}${etq}`,
        estado: 'Disponible',
      });
      assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
      creados.push((r.cuerpo as { equipo: { id: string } }).equipo.id);
    }
    [portatil, mouse] = creados;
  });

  after(async () => {
    await borrarEquipos(creados);
    await suite.limpiar();
  });

  const ids = async (clase: string) => {
    const r = await c.get(`/api/equipos?clase=${clase}&q=${suite.prefijo}`);
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));
    return (r.cuerpo as { filas: { id: string }[] }).filas.map((f) => f.id);
  };

  it('«equipo» trae el portátil y no el mouse; «periferico», al revés', async () => {
    const equipos = await ids('equipo');
    assert.ok(equipos.includes(portatil) && !equipos.includes(mouse));
    const perifericos = await ids('periferico');
    assert.ok(perifericos.includes(mouse) && !perifericos.includes(portatil));
  });

  it('una clase que no existe es 400, no una lista vacía', async () => {
    assert.equal((await c.get('/api/equipos?clase=otra')).estado, 400);
  });

  it('los conteos por clase cuadran con SQL y suman el total del staff', async () => {
    const r = (await c.get('/api/equipos?porPagina=1')).cuerpo as {
      total: number;
      conteos_clase: { equipo: number; periferico: number };
    };
    const enSql = await equiposPorClaseSql();
    assert.equal(r.conteos_clase.equipo, enSql.equipo);
    assert.equal(r.conteos_clase.periferico, enSql.periferico);
    assert.equal(r.conteos_clase.equipo + r.conteos_clase.periferico, r.total);
  });
});

// ---------------------------------------------------------------------------
// Etiqueta «N/A»: es sin etiqueta, y por eso se repite (marcadores.ts)
// ---------------------------------------------------------------------------
//
// Escrito desde el pedido del usuario: «la etiqueta N/A debe ser repetible».
// Por los dos lados: los marcadores se repiten, una etiqueta real repetida no.

describe('etiqueta «N/A»: es sin etiqueta, y por eso se repite', () => {
  const suite = ambito('etqna');
  let admin: UsuarioDePrueba;
  const creados: string[] = [];
  let c: Cliente;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    c = nuevo();
    await c.entrar(admin.email, admin.password);
  });

  after(async () => {
    await borrarEquipos(creados);
    await suite.limpiar();
  });

  const alta = (etiqueta: string, serial: string) =>
    c.post('/api/equipos', { categoria: 'Diadema', etiqueta, serial, estado: 'Disponible' });

  it('dos equipos con etiqueta «N/A» entran, y los dos quedan sin etiqueta', async () => {
    for (const [i, etq] of ['N/A', 'n/a', 'Sin etiqueta', 'No tiene'].entries()) {
      const r = await alta(etq, `SN-${suite.prefijo}NA${i}`);
      assert.equal(r.estado, 201, `${etq}: ${JSON.stringify(r.cuerpo)}`);
      const e = (r.cuerpo as { equipo: { id: string; etiqueta: string | null } }).equipo;
      creados.push(e.id);
      assert.equal(e.etiqueta, null, `«${etq}» debía quedar sin etiqueta`);
    }
  });

  it('editar la etiqueta a «N/A» la deja vacía, aunque otro ya la tenga', async () => {
    const r = await alta(`${suite.prefijo}ED`, `SN-${suite.prefijo}ED`);
    const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);
    const p = await c.patch(`/api/equipos/${id}`, { etiqueta: 'N/A' });
    assert.equal(p.estado, 200, JSON.stringify(p.cuerpo));
    assert.equal((p.cuerpo as { equipo: { etiqueta: string | null } }).equipo.etiqueta, null);
  });

  it('una etiqueta real repetida sigue siendo 409 (el otro lado)', async () => {
    const etiqueta = `${suite.prefijo}REAL`;
    const a = await alta(etiqueta, `SN-${suite.prefijo}R1`);
    assert.equal(a.estado, 201);
    creados.push((a.cuerpo as { equipo: { id: string } }).equipo.id);
    const b = await alta(etiqueta, `SN-${suite.prefijo}R2`);
    assert.equal(b.estado, 409);
  });

  it('sin serial y con etiqueta «N/A» no hay forma de identificarlo: no entra como identificado', async () => {
    const etiqueta = `${suite.prefijo}MESA-ETQNA`;
    const r = await c.post('/api/equipos', {
      categoria: 'Desktop',
      etiqueta,
      estado: 'Disponible',
      accesorios: [{ categoria: 'Mouse', etiqueta: 'N/A' }],
    });
    assert.equal(r.estado, 400, 'un accesorio con solo «N/A» no se puede señalar');
    assert.equal(await contarEquiposConEtiqueta(etiqueta), 0);
  });
});

// ---------------------------------------------------------------------------
// Los desplegables de «¿a quién?» traen a TODAS las personas activas
// ---------------------------------------------------------------------------
//
// Con más de 200 personas, la lista se cortaba en orden alfabético (a la
// altura de «Santiago Lemus») porque los desplegables pedían la primera página
// del listado. Se prueba con 210 personas: más que el tope viejo.

describe('colaboradores activos: sin tope para los desplegables', () => {
  const suite = ambito('activos');
  let admin: UsuarioDePrueba;
  const ids: string[] = [];
  let c: Cliente;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    c = nuevo();
    await c.entrar(admin.email, admin.password);
    for (let i = 0; i < 210; i++) {
      ids.push(await crearEmpleado(`${suite.prefijo}Persona ${String(i).padStart(3, '0')}`));
    }
    // La última del alfabeto: la que el tope viejo dejaba fuera.
    ids.push(await crearEmpleado(`zzzz ${suite.prefijo}Ultima Persona`));
  });

  after(async () => {
    await borrarEmpleados(ids);
    await suite.limpiar();
  });

  it('trae a todas las activas, la última del alfabeto incluida, y cuadra con SQL', async () => {
    const r = await c.get('/api/empleados/activos');
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo).slice(0, 200));
    const { filas, total } = r.cuerpo as { filas: { id: string; nombre: string }[]; total: number };
    assert.ok(filas.length > 200, `solo vinieron ${filas.length}: sigue cortada`);
    assert.equal(filas.length, total, 'las filas no cuadran con el total');
    assert.equal(total, await contarEmpleadosActivosSql());
    assert.ok(
      filas.some((f) => f.nombre === `zzzz ${suite.prefijo}Ultima Persona`),
      'la última del alfabeto no vino',
    );
  });

  it('no trae a las inactivas (el otro lado)', async () => {
    const inactiva = await crearEmpleado(`${suite.prefijo}Inactiva`);
    ids.push(inactiva);
    assert.equal((await c.patch(`/api/empleados/${inactiva}`, { activo: false })).estado, 200);
    const r = await c.get('/api/empleados/activos');
    const filas = (r.cuerpo as { filas: { id: string }[] }).filas;
    assert.ok(!filas.some((f) => f.id === inactiva), 'trajo a una persona inactiva');
  });

  it('«activos» no se confunde con un id de colaborador', async () => {
    const r = await c.get('/api/empleados/activos');
    assert.notEqual(r.estado, 400);
  });
});

// ---------------------------------------------------------------------------
// «Entregar equipos» ve TODO lo entregable, no la primera página del inventario
// ---------------------------------------------------------------------------

describe('equipos entregables: sin tope, y solo lo que se puede entregar', () => {
  const suite = ambito('entreg');
  let admin: UsuarioDePrueba;
  let persona: string;
  const ids: string[] = [];
  let c: Cliente;
  let asignado: string;
  let infra: string;

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    persona = await crearEmpleado(`${suite.prefijo}Persona Entregas`);
    c = nuevo();
    await c.entrar(admin.email, admin.password);
    for (let i = 0; i < 205; i++) {
      const r = await c.post('/api/equipos', {
        categoria: 'Portátil',
        etiqueta: `${suite.prefijo}P${String(i).padStart(3, '0')}`,
        estado: 'Disponible',
      });
      ids.push((r.cuerpo as { equipo: { id: string } }).equipo.id);
    }
    const a = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}ASIG`,
      estado: 'Asignado',
      empleado_id: persona,
    });
    asignado = (a.cuerpo as { equipo: { id: string } }).equipo.id;
    ids.push(asignado);
    const b = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}INFRA`,
      estado: 'Disponible',
    });
    infra = (b.cuerpo as { equipo: { id: string } }).equipo.id;
    ids.push(infra);
    await marcarNoAsignable(infra);
  });

  after(async () => {
    await borrarEquipos(ids);
    await borrarEmpleados([persona]);
    await suite.limpiar();
  });

  it('trae los 205 de la suite, más que el tope viejo, y nada asignado ni de infraestructura', async () => {
    const r = await c.get('/api/equipos/entregables');
    assert.equal(r.estado, 200);
    const { filas, total } = r.cuerpo as {
      filas: { id: string; estado: string; asignable: boolean }[];
      total: number;
    };
    assert.equal(filas.length, total);
    const suyos = filas.filter((f) => ids.includes(f.id));
    assert.equal(suyos.length, 205, `vinieron ${suyos.length} de la suite`);
    assert.ok(!filas.some((f) => f.id === asignado), 'trajo uno asignado');
    assert.ok(!filas.some((f) => f.id === infra), 'trajo uno de infraestructura');
    assert.ok(
      filas.every((f) => (f.estado === 'Disponible' || f.estado === 'Reservado') && f.asignable),
      'trajo algo que no se puede entregar',
    );
  });

  it('«entregables» no se confunde con un id de equipo', async () => {
    assert.notEqual((await c.get('/api/equipos/entregables')).estado, 400);
  });
});

// ---------------------------------------------------------------------------
// 0028: uso exclusivo (Préstamo interno / Eventos)
// ---------------------------------------------------------------------------
//
// Escrito desde la decisión del usuario: «solo para que no asignen los
// equipos, sino que están en un préstamo entre empresas o que es exclusivo
// para eventos», y del pool (a nombre de nadie). Por los dos lados: lo que se
// bloquea y lo que sigue funcionando.

describe('uso exclusivo: Préstamo interno y Eventos no se asignan', () => {
  const suite = ambito('uso');
  let admin: UsuarioDePrueba;
  let persona: string;
  let otraSede: string;
  const creados: string[] = [];
  let c: Cliente;

  const nuevo_ = async (etq: string, uso: string | null) => {
    const r = await c.post('/api/equipos', {
      categoria: 'Portátil',
      etiqueta: `${suite.prefijo}${etq}`,
      estado: 'Disponible',
      sede_id: await primeraSede(),
      empresa: 'RIWI',
      ...(uso ? { uso_exclusivo: uso } : {}),
    });
    assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
    const id = (r.cuerpo as { equipo: { id: string } }).equipo.id;
    creados.push(id);
    return id;
  };

  before(async () => {
    admin = await suite.crearUsuario({ sufijo: 'admin', rol: 'admin' });
    persona = await crearEmpleado(`${suite.prefijo}Persona Uso`);
    otraSede = await segundaSede();
    c = nuevo();
    await c.entrar(admin.email, admin.password);
  });

  after(async () => {
    for (const id of creados) {
      const t = await trasladoAbiertoDe(id);
      if (t) await c.post(`/api/movimientos/${t.id}/confirmar`, {});
    }
    await borrarEquipos(creados);
    await borrarEmpleados([persona]);
    await suite.limpiar();
  });

  it('uno de eventos no se asigna, ni se reserva, ni se presta: 409 que lo dice', async () => {
    const id = await nuevo_('EV1', 'Eventos');
    for (const [op, cuerpo] of [
      ['asignar', { empleado_id: persona }],
      ['reservar', {}],
      ['prestar', { prestado_a: 'ISF' }],
    ] as const) {
      const r = await c.post(`/api/equipos/${id}/${op}`, cuerpo);
      assert.equal(r.estado, 409, `${op}: ${JSON.stringify(r.cuerpo)}`);
      assert.match(JSON.stringify(r.cuerpo), /eventos/i);
    }
    assert.equal(await estadoDe(id), 'Disponible');
  });

  it('uno de eventos sí se traslada (el otro lado: no se bloquea todo)', async () => {
    const id = await nuevo_('EV2', 'Eventos');
    const r = await c.post(`/api/equipos/${id}/trasladar`, { sede_destino_id: otraSede });
    assert.equal(r.estado, 200, JSON.stringify(r.cuerpo));
  });

  it('uno de préstamo interno se presta a otra empresa, pero no se asigna', async () => {
    const id = await nuevo_('PI1', 'Préstamo interno');
    const a = await c.post(`/api/equipos/${id}/asignar`, { empleado_id: persona });
    assert.equal(a.estado, 409);
    const p = await c.post(`/api/equipos/${id}/prestar`, { prestado_a: 'ISF' });
    assert.equal(p.estado, 200, JSON.stringify(p.cuerpo));
    assert.equal(await estadoDe(id), 'Prestado');
  });

  it('el catálogo pinta los botones con la misma regla', async () => {
    const r = await c.get('/api/transiciones');
    const cat = r.cuerpo as { por_estado_uso: Record<string, Record<string, string[]>> };
    const ev = cat.por_estado_uso['Eventos']['Disponible'];
    const pi = cat.por_estado_uso['Préstamo interno']['Disponible'];
    assert.ok(!ev.includes('asignar') && !ev.includes('reservar') && !ev.includes('prestar'));
    assert.ok(ev.includes('trasladar'));
    assert.ok(pi.includes('prestar') && !pi.includes('asignar'));
  });

  it('no se puede marcar uno que está asignado (409), y sí uno libre', async () => {
    const id = await nuevo_('MARCA', null);
    await c.post(`/api/equipos/${id}/asignar`, { empleado_id: persona });
    const malo = await c.patch(`/api/equipos/${id}`, { uso_exclusivo: 'Eventos' });
    assert.equal(malo.estado, 409);
    await c.post(`/api/equipos/${id}/devolver`, {});
    const bien = await c.patch(`/api/equipos/${id}`, { uso_exclusivo: 'Eventos' });
    assert.equal(bien.estado, 200, JSON.stringify(bien.cuerpo));
    const quitar = await c.patch(`/api/equipos/${id}`, { uso_exclusivo: null });
    assert.equal(quitar.estado, 200);
  });

  it('«Entregar equipos» no los ofrece, y el filtro los encuentra', async () => {
    const ev = await nuevo_('EV3', 'Eventos');
    const libre = await nuevo_('LIBRE', null);
    const e = (await c.get('/api/equipos/entregables')).cuerpo as { filas: { id: string }[] };
    assert.ok(!e.filas.some((f) => f.id === ev), 'ofreció uno de eventos');
    assert.ok(e.filas.some((f) => f.id === libre), 'no ofreció uno libre');
    const f = (await c.get(`/api/equipos?uso=Eventos&q=${encodeURIComponent(suite.prefijo)}`))
      .cuerpo as { filas: { id: string; uso_exclusivo: string | null }[] };
    assert.ok(f.filas.length > 0 && f.filas.every((x) => x.uso_exclusivo === 'Eventos'));
    assert.ok(f.filas.some((x) => x.id === ev));
  });
});
