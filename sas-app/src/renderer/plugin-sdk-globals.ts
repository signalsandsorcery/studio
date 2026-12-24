/**
 * Plugin SDK Globals
 *
 * Exposes React, ReactDOM, and shared UI components as globals so that
 * external plugin UMD bundles can reference the host's React instance
 * instead of bundling their own (which breaks hooks due to duplicate React).
 *
 * Plugins built with rollup externals:
 *   external: ['react', 'react-dom']
 *   globals: { react: 'React', 'react-dom': 'ReactDOM' }
 *
 * Plugin UMD bundles can also access shared SDK components via window.__SAS_SDK__.
 */

import React from 'react';
import ReactDOM from 'react-dom';
import * as SDK from '@signalsandsorcery/plugin-sdk';
import { panelFromMain } from './services/panel-from-main';

// Use globalThis to avoid TypeScript window type issues
const g = globalThis as unknown as Record<string, unknown>;

// Expose React and ReactDOM as globals (required for UMD externals)
g.React = React;
g.ReactDOM = ReactDOM;

// A plugin without a renderer bundle: its main file calls this (services/panel-from-main.ts).
g.__SAS_PANEL_FROM_MAIN__ = panelFromMain;

// Expose shared SDK components and utilities under __SAS_SDK__
g.__SAS_SDK__ = {
  React,
  ReactDOM,
  version: SDK.PLUGIN_SDK_VERSION,
  ...SDK,
};
