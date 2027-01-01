/** The page's half: a plugin's main file, as the app serves it, becomes the panel the workstation shows. */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { panelFromMain } from '../panel-from-main';

const show = (id: string, code: string): void => {
  // The wrapping of main/services/plugin-protocol.ts.
  new Function('__SAS_PANEL_FROM_MAIN__', `__SAS_PANEL_FROM_MAIN__(${JSON.stringify(id)}, function (module, exports, require) {${code}\n});`)(panelFromMain);
  const { Panel } = (window as unknown as Record<string, { Panel: React.ComponentType }>)[`SASPlugin_${id.replace(/[^a-zA-Z0-9]/g, '_')}`];
  render(<Panel />);
};
const hello = (more = ''): string => `var jsx = require('react/jsx-runtime'); var react = require('react'); var sdk = require('@signalsandsorcery/plugin-sdk'); ${more}
  class Hello { activate() {} getUIComponent() { return function Panel() { var s = react.useState('Hello from outside'); return jsx.jsx('b', { children: s[0] + ' ' + typeof sdk.TrackRow }); }; } }
  module.exports = { Hello: Hello, default: Hello };`;

it('shows the component of the class, with the page\'s own React and SDK', () => {
  show('hello', hello());
  expect(screen.getByText(/^Hello from outside (function|object)$/)).toBeTruthy();
});

it.each([
  ['the plugin itself', 'module.exports = { activate() {}, getUIComponent() { return Panel; } };'],
  ['its class', 'module.exports = class { activate() {} getUIComponent() { return Panel; } };'],
])('shows the panel of a file without a build, that exports %s', (_, code) => {
  show('plain', `const { createElement } = require('react'); const Panel = () => createElement('b', null, 'Written by hand'); ${code}`);
  expect(screen.getByText('Written by hand')).toBeTruthy();
});

it.each([
  ['a module the page does not have', hello("require('fs');"), /can't be shown: it needs "fs"/],
  ['no plugin in it', 'exports.x = 1;', /can't be shown: getUIComponent\(\) returns no component/],
  ['a throw', 'throw Error("no luck");', /can't be shown: no luck/],
])('says in the panel why it is not there: %s', (_, code, why) => {
  show('hello', code);
  expect(screen.getByTestId('panel-not-shown').textContent).toMatch(why);
});
