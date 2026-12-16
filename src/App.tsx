import React, { useCallback, useEffect, useState } from 'react';

import type {
  EmpleadoConConteo,
  EquipoConMotivos,
  EstadoEquipo,
  ResumenEquipos,
  UsuarioSesion,
} from './types';
import { api } from './lib/api';
import { useSondeo } from './lib/sondeo';
import { CambiarPassword } from './components/CambiarPassword';
import { Login } from './components/Login';

import { Header } from './components/Header';
import { Sidebar } from './components/Sidebar';
import { DashboardView } from './components/DashboardView';
import { DisponiblesView } from './components/DisponiblesView';
import { InventoryView } from './components/InventoryView';
import { SedesView } from './components/SedesView';
import { EmployeesView } from './components/EmployeesView';
import { MaintenanceView } from './components/MaintenanceView';
import { HandoverDocumentView } from './components/HandoverDocumentView';
import { LicensesView } from './components/LicensesView';

import { OnboardingModal } from './components/OnboardingModal';
import { OffboardingModal } from './components/OffboardingModal';
import { NewDeviceModal } from './components/NewDeviceModal';
import { BarreraErrores } from './components/BarreraErrores';

export function App() {
  const [activeTab, setActiveTab] = useState<string>('inventory');
  const [searchTerm, setSearchTerm] = useState<string>('');

  /**
   * `undefined` mientras se pregunta quién soy. Sin ese tercer estado, la
   * aplicación parpadearía enseñando el login a alguien que ya tiene sesión.
   */
  const [usuario, setUsuario] = useState<UsuarioSesion | null | undefined>(undefined);

  useEffect(() => {
    api.yo().then(
      (r) => setUsuario(r.usuario),
      () => setUsuario(null), // 401, o el servidor no responde: a la puerta
    );
  }, []);

  /**
   * Los dos contadores del sidebar, y nada más.
   *
   * Cada vista pide sus propios datos; lo único que `App` necesita saber es lo
   * que se pinta fuera de la vista activa. `null` mientras no se sepa: si la
   * consulta falla, el badge no aparece, que no es lo mismo que enseñar un
   * cero que nadie contó.
   */
  const [resumen, setResumen] = useState<ResumenEquipos | null>(null);

  const recargarResumen = useCallback(() => {
    api.resumenEquipos().then(setResumen, () => setResumen(null));
  }, []);

  useEffect(() => {
    // Con la contraseña temporal el servidor no deja pedir nada más (0025).
    if (usuario && !usuario.debe_cambiar_password) recargarResumen();
  }, [usuario, recargarResumen]);

  // Los contadores de la barra lateral, al día con lo que hacen otros. Si un
  // tic falla se conserva el último resumen: `null` diría «no se sabe», y un
  // tic perdido no es eso.
  useSondeo(() =>
    usuario && !usuario.debe_cambiar_password
      ? api.resumenEquipos().then(setResumen)
      : undefined,
  );

  const [isOnboardingModalOpen, setIsOnboardingModalOpen] = useState<boolean>(false);
  /**
   * El offboarding necesita saber DE QUIÉN. Es la operación contraria a la
   * entrega —devuelve equipos en vez de asignarlos— y hasta ahora su botón
   * abría el asistente de entrega, que hacía justo lo contrario.
   */
  const [empleadoSaliente, setEmpleadoSaliente] = useState<EmpleadoConConteo | null>(null);
  const [isNewDeviceModalOpen, setIsNewDeviceModalOpen] = useState<boolean>(false);
  const [equipoParaActa, setEquipoParaActa] = useState<EquipoConMotivos | null>(null);

  const handleGenerarActa = (equipo: EquipoConMotivos) => {
    setEquipoParaActa(equipo);
    setActiveTab('documents');
  };

  const handleSolicitarMantenimiento = () => setActiveTab('maintenance');
  const handleCerrarSesion = useCallback(async () => {
  try {
    await api.salir();
    setUsuario(null);
    setResumen(null);
  } catch (error) {
    console.error('Error al cerrar sesión:', error);
    alert('No se pudo cerrar la sesión. Inténtalo nuevamente.');
  }
}, []);

  /**
   * Un estado sin filas no viene en `por_estado` —`GROUP BY` no devuelve grupos
   * vacíos—, y hoy es el caso de 'En mantenimiento'. La ausencia se lee como
   * cero; el `null` de `resumen` es «no se sabe» y se propaga tal cual.
   */
  const conteoDe = (estado: EstadoEquipo): number | null =>
    resumen ? (resumen.por_estado.find((e) => e.estado === estado)?.equipos ?? 0) : null;

  /**
   * D13: «en tránsito» dejó de ser un estado del equipo y pasó a derivarse de
   * que exista un traslado sin confirmar. No sale de `por_estado`, sale de su
   * propio conteo — un equipo que viaja sigue estando `Asignado`.
   */
  const enTransito = resumen ? resumen.traslados_abiertos : null;
  // El badge cuenta lo mismo que la vista de Mantenimiento, que tiene los
  // partes de los dos: staff y salas (D53 los separa en el dashboard).
  const enMantenimiento =
    resumen === null
      ? null
      : (conteoDe('En mantenimiento') ?? 0) +
        (resumen.salas.por_estado.find((e) => e.estado === 'En mantenimiento')?.equipos ?? 0);

  if (usuario === undefined) {
    return <div className="min-h-screen bg-surface-alt" aria-busy="true" />;
  }
  if (usuario === null) {
    return <Login onEntrar={setUsuario} />;
  }
  // 0025. Con la contraseña temporal, antes que nada, una propia.
  if (usuario.debe_cambiar_password) {
    return (
      <CambiarPassword
        usuario={usuario}
        onCambiada={setUsuario}
        onSalir={() => void handleCerrarSesion()}
      />
    );
  }

  return (
    <div className="min-h-screen bg-surface-alt text-ink flex flex-col font-sans antialiased selection:bg-brand selection:text-white">
     <Header
      setActiveTab={setActiveTab}
      onOpenOnboardingModal={() => setIsOnboardingModalOpen(true)}
      onCerrarSesion={handleCerrarSesion}
    />

      <div className="flex-1 flex overflow-hidden max-w-[1920px] w-full mx-auto">
        <Sidebar
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          enTransitoCount={enTransito}
          maintenanceCount={enMantenimiento}
        />

      <main className="ml-[18rem] mt-6 min-w-0 flex-1 px-6 pt-4">
        {/* Si una vista falla al dibujarse, cae solo ella: el menú y la barra
            siguen. `key` la reinicia al cambiar de pestaña, para que el aviso
            no se quede pegado en la siguiente. */}
        <BarreraErrores key={activeTab}>
          {/* Conectada: pide su resumen agregado por su cuenta. */}
          {activeTab === 'dashboard' && (
            <DashboardView
              setActiveTab={setActiveTab}
              onAbrirDisponibles={() => setActiveTab('disponibles')}
              onOpenNewDeviceModal={() => setIsNewDeviceModalOpen(true)}
              onOpenOnboardingModal={() => setIsOnboardingModalOpen(true)}
            />
          )}

          {/* D53. Se abre desde el botón «Disponibles» del dashboard. */}
          {activeTab === 'disponibles' && <DisponiblesView onVolver={() => setActiveTab('dashboard')} />}

          {/* La única conectada a Postgres. Se pide sus datos ella sola. */}
          {activeTab === 'inventory' && (
            <InventoryView
              searchTerm={searchTerm}
              setSearchTerm={setSearchTerm}
              onOpenNewDeviceModal={() => setIsNewDeviceModalOpen(true)}
              onGenerarActa={handleGenerarActa}
              onSolicitarMantenimiento={handleSolicitarMantenimiento}
              onEquipoMutado={recargarResumen}
            />
          )}

          {/* Confirmar un traslado cambia el badge del sidebar, que se pinta
              fuera de la vista: por eso avisa hacia arriba. */}
          {activeTab === 'logistics' && <SedesView onTrasladoConfirmado={recargarResumen} esAdmin={usuario.rol === 'admin'} />}

          {/* Conectada: se pide sus datos ella sola. */}
          {activeTab === 'employees' && (
            <EmployeesView
              onOpenOnboardingModal={() => setIsOnboardingModalOpen(true)}
              onOpenOffboardingModal={setEmpleadoSaliente}
            />
          )}

          {activeTab === 'maintenance' && <MaintenanceView />}

          {/* Conectada: lee equipos, empleados y sedes por su cuenta. */}
          {activeTab === 'documents' && (
            <HandoverDocumentView
              equipoSeleccionado={equipoParaActa}
              onActaEmitida={recargarResumen}
            />
          )}

          {/* Conectada: pide sus licencias y sus equipos por su cuenta. */}
          {activeTab === 'licenses' && <LicensesView />}
        </BarreraErrores>
        </main>
      </div>

      <BarreraErrores donde="esta ventana" onCerrar={() => setIsOnboardingModalOpen(false)}>
        <OnboardingModal
          isOpen={isOnboardingModalOpen}
          onClose={() => setIsOnboardingModalOpen(false)}
          onAsignado={recargarResumen}
        />
      </BarreraErrores>

      <BarreraErrores donde="esta ventana" onCerrar={() => setEmpleadoSaliente(null)}>
        <OffboardingModal
          isOpen={empleadoSaliente !== null}
          empleado={empleadoSaliente}
          onClose={() => setEmpleadoSaliente(null)}
          onCambio={recargarResumen}
        />
      </BarreraErrores>

      <BarreraErrores donde="esta ventana" onCerrar={() => setIsNewDeviceModalOpen(false)}>
        <NewDeviceModal
          isOpen={isNewDeviceModalOpen}
          onClose={() => setIsNewDeviceModalOpen(false)}
          onCreado={recargarResumen}
        />
      </BarreraErrores>
    </div>
  );
}

export default App;
