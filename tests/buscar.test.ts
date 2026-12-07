/**
 * El buscador de las listas (`src/lib/buscar.ts`).
 *
 * Escrito desde el pedido del usuario: buscadores en los desplegables grandes
 * —el de colaboradores del acta con cientos de nombres— para encontrar a la
 * persona escribiendo, no bajando por la lista. Por los dos lados: lo que debe
 * encontrar y lo que no.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { coincide, normalizar } from '../src/lib/buscar.js';

describe('buscador de listas', () => {
  it('tildes, ñ y mayúsculas no cuentan', () => {
    assert.equal(normalizar('María Peña GÓMEZ'), 'maria pena gomez');
    assert.ok(coincide(['María Peña'], 'maria pena'));
    assert.ok(coincide(['Jose Garcia'], 'José García'), 'también al revés: tilde en la consulta');
  });

  it('cada palabra se busca aparte, en cualquier campo y en cualquier orden', () => {
    const ana = ['Ana López', 'Analista', 'RIWI'];
    assert.ok(coincide(ana, 'riwi ana'));
    assert.ok(coincide(ana, 'lopez analis'));
  });

  it('si una sola palabra no aparece, no cuadra (el otro lado)', () => {
    const ana = ['Ana López', 'Analista', 'RIWI'];
    assert.equal(coincide(ana, 'ana bbl'), false);
    assert.equal(coincide(['Mouse Logitech M170', null, '2238LZ0'], 'teclado'), false);
  });

  it('una consulta vacía o de espacios no esconde nada', () => {
    assert.ok(coincide(['Cualquiera'], ''));
    assert.ok(coincide(['Cualquiera'], '   '));
  });

  it('los campos vacíos no rompen ni cuadran por accidente', () => {
    assert.ok(coincide([null, undefined, 'HP EliteBook'], 'elitebook'));
    assert.equal(coincide([null, undefined], 'null'), false, '«null» no es texto del equipo');
  });
});
