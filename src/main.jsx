import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';

// Phase O: activate the async font stylesheet after first paint.
requestAnimationFrame(() => document.querySelector('link[data-fonts]')?.setAttribute('media', 'all'));
createRoot(document.getElementById('root')).render(<React.StrictMode><App /></React.StrictMode>);
