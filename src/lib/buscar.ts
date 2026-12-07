/**
 * Búsqueda de texto en las listas del cliente: colaboradores, equipos y
 * periféricos.
 *
 * Dos reglas, porque quien busca escribe rápido y sin cuidar la ortografía:
 *
 * - **Tildes, ñ y mayúsculas no cuentan**: «garcia» encuentra a «García» y
 *   «pena» a «Peña». Quitarlas de los dos lados es lo que hace que buscar un
 *   nombre funcione a la primera.
 * - **Cada palabra se busca por separado y tienen que aparecer todas**, en
 *   cualquier campo y en cualquier orden: «ana riwi» encuentra a la Ana de
 *   RIWI y no a todas las Ana ni a todo RIWI. Buscar la frase entera fallaría
 *   en cuanto el orden no fuese el del nombre guardado.
 */

/** Minúsculas, sin tildes ni diéresis, y la ñ como n. */
export const normalizar = (texto: string): string =>
  texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();

/**
 * ¿Los campos cuadran con la consulta? Una consulta vacía cuadra con todo: un
 * buscador en blanco no esconde nada.
 */
export const coincide = (
  campos: readonly (string | null | undefined)[],
  consulta: string,
): boolean => {
  const palabras = normalizar(consulta).split(/\s+/).filter(Boolean);
  if (!palabras.length) return true;
  const pajar = normalizar(campos.filter(Boolean).join(' '));
  return palabras.every((p) => pajar.includes(p));
};
