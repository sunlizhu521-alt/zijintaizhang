import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { UDI_BASE } from '../shared/udi.js';
import './styles.css';
import './brief.css';

const root = createRoot(document.getElementById('root'));
const render = Page => root.render(<React.StrictMode><Page /></React.StrictMode>);
if (window.location.pathname.replace(/\/$/, '') === UDI_BASE) {
  import('./UdiLookup.jsx').then(({ default: UdiLookup }) => render(UdiLookup));
} else {
  render(App);
}
