// Polyfills must be imported first for Safari compatibility
import './polyfills';

import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import './globals.css';
import { App } from './app';
import './i18n/i18n';
import { SignInRequired } from './components/account-menu/sign-in-required';
import {
    SERVER_STORAGE,
    bootstrapServerSync,
    localDatabaseName,
} from './lib/server-sync/engine';

// Fork: resolve the signed-in account first (one browser database per account).
bootstrapServerSync().finally(() => {
    const blocked = SERVER_STORAGE && localDatabaseName() === 'ChartDB';
    ReactDOM.createRoot(document.getElementById('root')!).render(
        <React.StrictMode>
            {blocked ? <SignInRequired /> : <App />}
        </React.StrictMode>
    );
});
