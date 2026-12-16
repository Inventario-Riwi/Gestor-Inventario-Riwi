import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import { BarreraErrores } from './components/BarreraErrores';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* La última red: lo que falle fuera de las vistas y ventanas (barra,
        menú) enseña el aviso en vez de dejar la página en blanco. */}
    <BarreraErrores donde="la aplicación">
      <App />
    </BarreraErrores>
  </StrictMode>,
);
