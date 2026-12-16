# Traspaso: dónde quedó RiwiStock y cómo seguir

Para retomar el trabajo en otra máquina o en otra sesión sin depender de la
memoria de nadie. Escrito el 20 de noviembre de 2026; actualizado el 16 de
diciembre de 2026 (§ 4b y pendientes).

Las fuentes de verdad siguen siendo las de `CLAUDE.md` (plan, `decisiones-0x.md`,
`esquema.md`, `despliegue.md`). Este documento no las repite: dice **en qué
estado está todo** y **qué falta**.

---

## 0. Si te sumas al proyecto

Para la persona de TI que entra a ayudar con cambios:

1. **Clona** el repositorio con tu cuenta corporativa y cámbiate a la rama de
   trabajo:
   ```bash
   git clone https://github.com/Inventario-Riwi/Gestor-Inventario-Riwi.git
   cd Gestor-Inventario-Riwi
   git checkout mejoras-y-despliegue-interno
   ```
2. **Prepara la máquina** con § 2: Node, Docker Desktop, tu propio `.env`
   copiado de `.env.example` y con contraseñas **nuevas, generadas por ti**.
   Nunca uses el `.env` de otra persona ni el de producción.
3. **Abre Claude Code en esa carpeta.** Lee `CLAUDE.md` y este documento solo.
   Pídele lo que necesites en español; seguirá las reglas de § 7.
4. **Antes de empezar cada cambio**, trae lo último: `git pull`.

Para trabajar en paralelo sin pisarse:

- **Avisa en qué vas a trabajar** antes de empezar, y no toquen las dos el
  mismo archivo a la vez (las vistas son grandes: `InventoryView.tsx`,
  `HandoverDocumentView.tsx`).
- Para cambios largos, una **rama propia** que salga de
  `mejoras-y-despliegue-interno` y se fusione cuando esté probada. Los cambios
  pequeños pueden ir directo a la rama, después de `git pull`.
- Ningún cambio se sube sin `npm run lint`, `npm test` (el único criterio) y,
  si tocó la base, `npm run db:verificar`.
- **Producción solo la actualiza una persona** a la vez (`git pull` y
  `bash desplegar.sh` en la VM). Dos despliegues a la vez pueden chocar en las
  migraciones.
- Nada de contraseñas, claves, la `ENCRYPTION_KEY` ni los Excel de
  `data/origen/` en chats, correos o commits. Si necesitas un secreto, se pide
  por el gestor de contraseñas corporativo.

---

## 1. Estado en una línea

En producción y en uso. La aplicación corre en la VM interna de Medellín (ver
`despliegue.md` § «Red interna»), RIWI y Blackbird Labs están cargados, y falta
migrar **Emerald Fire** (prevista para esta semana).

| Qué | Dónde está |
|---|---|
| Código | GitHub `Inventario-Riwi/Gestor-Inventario-Riwi`, rama **`mejoras-y-despliegue-interno`** (todavía no fusionada a `master`) |
| Producción | VM de Proxmox en Medellín, carpeta `~/riwistock`, desplegada desde esa misma rama |
| Migraciones | Hasta **0029** (`0029_reversion_de_baja.sql`) |
| Tests | `npm test`: 281 en verde al cierre del 9 de diciembre (el número crece con cada cambio) |
| Manual para el equipo de TI | `docs/manual/generar-manual.cjs` (ver § 6) |

---

## 2. Arrancar en otra máquina

Lo general está en `despliegue.md` § «Puesta en marcha». Lo que **no** viaja con
el repositorio y hay que traer aparte, por canal seguro:

| Qué | Por qué no está en Git | De dónde sale |
|---|---|---|
| `.env` | Credenciales locales | Copiar `.env.example` y rellenar. Generar contraseñas nuevas |
| `ENCRYPTION_KEY` de **producción** | Descifra BIOS y licencias | Gestor de contraseñas corporativo (custodia: analista y líder de TI). Ver `despliegue.md` § «Custodia» |
| `data/origen/` (los Excel) | Contienen contraseñas en claro (regla 6 de `CLAUDE.md`) | Copia controlada, nunca por correo ni chat |

### Particularidades de Windows (la máquina donde se construyó)

- `npm.cmd` en vez de `npm` desde PowerShell: la política de ejecución bloquea
  `npm.ps1`.
- La base local escucha en el **5433**, no en el 5432 (`despliegue.md`).
- Docker Desktop tiene que estar **abierto**; si no, todo falla con
  `ECONNREFUSED` o «Error interno».
- `PORT` del servidor: por defecto 3000. Si otra aplicación lo ocupa, arrancar
  con `PORT=3100`. Producción ya pasa `PORT=3000`.
- No hay Python ni poppler: los PDF se generan con `pdfkit`, que ya está en las
  dependencias.

---

## 3. Producción: lo que hay y cómo se opera

Los comandos van **uno por uno** por SSH a la VM, desde `~/riwistock`.

| Tarea | Comando |
|---|---|
| Actualizar | `git pull` y luego `bash desplegar.sh` (respalda, migra, levanta y comprueba) |
| Respaldo manual | `sudo bash db/respaldar.sh` (el automático corre a las 3:15 a. m., guarda 14) |
| Crear una cuenta | `sudo docker compose -f docker-compose.produccion.yml exec -it app node dist/herramientas/crear-usuario.cjs <correo> "<Nombre>" <admin\|tecnico> --temporal` |
| Borrar un equipo registrado por error | `sudo bash db/borrar-equipo.sh "<ETIQUETA>"` (ensayo) y luego `sudo CONFIRMAR=BORRAR bash db/borrar-equipo.sh "<ETIQUETA>" --en-serio` |
| Dejar un solo colaborador y sus equipos | `sudo bash db/dejar-solo-a.sh "<Nombre>"` (ensayo) y luego con `CONFIRMAR=BORRAR ... --en-serio` |

Reglas de operación que se han mantenido todo el proyecto:

- **Respaldo antes de cualquier borrado**, y siempre el ensayo primero.
- Las contraseñas temporales se generan en el **gestor de contraseñas** y se
  comparten por él. Nunca en un chat, un correo o una captura.
- Un equipo que existió y salió del inventario **se da de baja**, no se borra.
  Borrar es solo para registros que no debieron existir.

---

## 4. Lo que se construyó en esta tanda (de la 0021 a la 0029)

Por orden, con su commit o decisión para ir al detalle:

| Tema | Dónde mirar |
|---|---|
| Emerald Fire como tercera empresa, colores por empresa | 0021 |
| Sedes: Medellín, Barranquilla, Cartagena, Remoto; residencia de remotos | 0022, `rutas/empleados.ts` |
| Conjuntos (computador + partes) y centros de entrenamiento | 0024 |
| Cambio de contraseña obligatorio en el primer ingreso | 0025 |
| Formulario de alta por tipo; Tablet e IMEI | 0026, `src/lib/tipos-equipo.ts` |
| Salas de entrenamiento: puestos completos, mouse sin serial | 0027, `SalasEntrenamiento.tsx` |
| Uso exclusivo: Préstamo interno y Eventos (no se asignan) | 0028, `PERMITIDAS_CON_USO` en `db/transiciones.ts` |
| Recuperar de baja | 0029 |
| Ventana de confirmación única y aviso de cambios sin guardar | `src/components/Confirmacion.tsx` |
| Reactivar ficha de colaborador | `EmployeesView.tsx` |
| Remotos: el equipo asignado queda en su residencia y la sigue | `mutar` en `db/repositorios/movimientos.ts` |
| «N/A» en serial o etiqueta = sin dato, repetible | `db/marcadores.ts` (compartido con el importador) |
| Nombre legible de periféricos | `src/lib/nombre-equipo.ts` |
| Empresas y sedes en tarjetas; botón Nueva sede (admin, con ciudad) | `src/lib/ubicaciones.ts` |
| Listas de colaboradores y de entregables sin el tope de 200 | `GET /api/empleados/activos`, `GET /api/equipos/entregables` |
| Equipos y periféricos como clases; filtros en un bloque; dashboard | D54, D55 en `decisiones-07.md` |

## 4b. Lo que se hizo en diciembre (sin migraciones nuevas)

Los dos commits están subidos a GitHub en la rama de trabajo. **Comprobar que
la VM los tiene** (`git log -1` en `~/riwistock`); si no, `git pull` y
`bash desplegar.sh`.

| Tema | Commit | Dónde mirar |
|---|---|---|
| Actas: equipos y periféricos en dos bloques, cada uno con su buscador, y sin el tope de 200 | `6860e93` | `HandoverDocumentView.tsx` |
| Buscador en los selectores grandes (colaboradores en actas, acciones, alta, onboarding, bandeja; equipos en Licencias) | `6860e93` | `SelectorBuscable.tsx`, `src/lib/buscar.ts` |
| Licencias: el selector de equipos carga todos, página a página | `6860e93` | `LicensesView.tsx` |
| Préstamos: al prestar se elige quién lo tiene en la empresa que lo recibe, o queda «Libre en X»; botón «Cambiar quién lo tiene»; el historial guarda a quién se entregó | `9b7bba1` | `validarTenedor` en `db/repositorios/equipos.ts`, `mutar` en `movimientos.ts`, `AccionesEquipo.tsx` |
| Emerald Fire emite actas (`EF-0000`), formato de BBL, sin logo hasta que lo haya | 16-dic | D56, `db/acta-formato.ts` |
| Entregar un equipo a alguien de otra empresa lo presta (también desde el acta); devolverlo lo recupera; «(préstamo)» en la columna Propietario; plantilla de acta `2` | 16-dic | D57, `mutar` en `movimientos.ts` |
| La sede de un equipo prestado es la de quien lo tiene (traslado confirmado) | 16-dic | D57, `db/repositorios/traslados-internos.ts` |

La regla del préstamo: quien lo tiene es una persona **activa** de la empresa
que lo recibe, o alguien en «Sin clasificar» (D28). Alguien de otra empresa da
400 y no se escribe nada. Está también en `verificar-datos.sql`.

---

## 5. Pendientes

### Datos y producción

- [ ] **Migrar Emerald Fire** (esta semana). Ajustar su catálogo en
      `db/hojas.ts` como se hizo con RIWI y BBL, probar con
      `node --import tsx db/importar.ts "<hoja|empresa>"` contra una base
      aparte, y cargar en producción con respaldo previo.
- [ ] **Mouse de las salas de entrenamiento**: el Excel no dice si cada puesto
      trae mouse. Si todos lo traen sin serial, el importador puede marcar
      `mouse_sin_serial`; si no, se marca a mano en la ficha. No se supone
      (regla 3).
- [ ] **VLAN 40**: confirmar que está en la regla de la FortiGate **y** en
      `REDES_PERMITIDAS` del `.env` de la VM.
- [ ] **Armenia y San Andrés**: crearlas en producción con Sedes → Nueva sede,
      si no se ha hecho.
- [ ] **Cuentas** que falten del equipo de TI, todas con `--temporal`.

### Red y acceso a la VM (diciembre)

- [ ] **SSH bloqueado.** Desde la misma red que la VM, el puerto 22 da
      «Connection timed out» y el 443 responde. Está dentro de la VM, casi
      seguro el firewall (`ufw`): la app entra porque Docker publica sus
      puertos sin pasar por él. Desde la consola de Proxmox:
      `sudo systemctl status ssh --no-pager`, `sudo ss -tlnp | grep ssh` y
      `sudo ufw status numbered`. Si `ufw` no permite el 22 desde la red
      de TI: `sudo ufw allow from <rango-de-TI> to any port 22 proto tcp`.
      Mientras tanto, los comandos de producción van por la consola de Proxmox.
- [ ] **Redes permitidas.** Se pidió habilitar la VLAN 10, la VLAN 12 y la de
      Barranquilla. Una red ausente de `REDES_PERMITIDAS` (en el `.env` de la
      VM) recibe **403 «Acceso restringido»**, no un error de conexión. Añadir los
      rangos separados por espacios, sin borrar los que hay, y aplicar con
      `sudo docker compose -f docker-compose.produccion.yml up -d caddy`. Las
      redes que no comparten segmento con la VM necesitan además la regla de la
      FortiGate hacia el 443. El rango de la VLAN 12 y el de Barranquilla están
      **por confirmar** en la FortiGate: no se han supuesto.
      Antes de añadir rangos, comprobar en `/data/acceso.log` de Caddy que
      `remote_ip` trae IPs de las sedes y no una `172.x` de Docker: si fuera
      lo segundo, añadir rangos no arreglaría nada.

### Infraestructura

- [ ] Instalar el certificado interno (CA de Caddy) en los equipos que entran,
      para que el navegador no muestre la advertencia.
- [ ] Pedir a quien administra el Proxmox copias de la VM y un disco de
      40–50 GB.
- [ ] Fusionar la rama a `master` y pasar la VM a desplegar desde `master`.

### Código

- [ ] Un `PATCH /api/equipos/:id` sin ningún campo válido responde 500 («No
      values to set») en vez de un 400 claro. Existe desde antes; lo enseña un
      test de campos cifrados.
- [x] ~~Prestar no quita la sede, y el verificador lo marca.~~ Resuelto el
      16-dic (D57): la sede de un prestado es la de quien lo tiene.
- [ ] **El logo de Emerald Fire** cuando lo tengan: `assets/logos/`, su ratio
      en `LOGO_RATIO` y subir `PLANTILLA_VERSION` (D56).
- [ ] §F2 de `verificar-datos.sql` no cuenta `Envío a mantenimiento` ni
      `Retorno de mantenimiento`: un equipo devuelto y luego enviado al taller
      puede salir en rojo sin estar mal. Visto el 16-dic, sin corregir.
- [ ] Lo abierto en `docs/pendientes.md` sigue vigente.

### Limpieza de la máquina de desarrollo

- [ ] **Docker en el portátil de Kevin, a medias** (diciembre): WSL2 y Docker
      Desktop instalados, falta **reiniciar** el equipo para que arranque el
      motor. Después: levantar la base local en el 5433, migrar y correr
      `npm test`. Mientras tanto se trabajó con un Postgres temporal fuera del
      repositorio.

- [ ] Bases de prueba locales: `inventario_demo`, `inventario_carga`,
      `inventario_carga_2`, `inventario_carga_3`.
- [ ] En la base de desarrollo: la cuenta `capturas@riwistock.test`, la ficha
      ficticia «Persona de Prueba» y las sedes Armenia y San Andrés creadas para
      probar.

---

## 6. El manual para el equipo de TI

El PDF lleva la dirección real del servidor, así que **no se sube**: se genera.

```bash
RIWISTOCK_URL="https://<ip-de-la-vm>" node docs/manual/generar-manual.cjs
```

Sale como `RiwiStock-Manual.pdf` en la raíz del proyecto. Para que Git no lo
recoja, añadirlo a `.git/info/exclude` en cada máquina (en la original ya está).
Si cambia una pantalla o un procedimiento, se edita el texto del generador y se
vuelve a generar.

---

## 7. Cómo se ha trabajado con el usuario

Para quien retome, sea persona o asistente:

- **Una mejora a la vez.** Antes de tocar código se explica en pocas líneas qué
  se va a hacer y se espera la aprobación.
- **Sin saturar**: respuestas cortas, en español, y los comandos para la VM uno
  por uno, porque se pegan a mano en la consola SSH.
- **Capturas** de lo hecho antes de pedir el commit.
- Los cambios se prueban en la aplicación local y con `npm test`; las
  operaciones de borrado, primero sobre una copia desechable de la base.
- Nada de contraseñas, claves ni la `ENCRYPTION_KEY` en el chat ni en el
  repositorio.
