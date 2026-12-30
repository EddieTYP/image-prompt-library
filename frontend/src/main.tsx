import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { applyDisplay, loadDisplay } from './utils/galleryDisplay';
import './styles.css';
import './gallery.css';
import './studio.css';
import './generation-review.css';

if (import.meta.env.VITE_DEMO_MODE === 'true') void import('./demo.css');

// Keep classic scrollbars stable when a modal opens. Overlay scrollbars need no reserved space.
const probe = document.createElement('div');
probe.style.cssText = 'position:absolute;visibility:hidden;overflow:scroll;width:50px;height:50px';
document.body.append(probe);
document.documentElement.toggleAttribute('data-overlay-scrollbars', probe.clientWidth === probe.offsetWidth);
probe.remove();
applyDisplay(loadDisplay());
createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
