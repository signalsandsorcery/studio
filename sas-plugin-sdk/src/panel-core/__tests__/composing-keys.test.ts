import type { KeyboardEvent } from 'react';
import { promptEnterToGenerate } from '../panel-helpers';

const enter = (native: { isComposing?: boolean; keyCode?: number }): KeyboardEvent<HTMLInputElement> =>
  ({ key: 'Enter', shiftKey: false, nativeEvent: native, preventDefault: jest.fn() }) as unknown as KeyboardEvent<HTMLInputElement>;

it("the Enter that takes an input method's word starts nothing; the next one generates", () => {
  const generate = jest.fn();
  const press = promptEnterToGenerate(generate);
  press(enter({ isComposing: true, keyCode: 229 }));
  press(enter({ isComposing: false, keyCode: 229 })); // Safari
  expect(generate).not.toHaveBeenCalled();
  press(enter({ isComposing: false, keyCode: 13 }));
  expect(generate).toHaveBeenCalledTimes(1);
});

it("Android's Enter generates, though its keyboard still has the last word open", () => {
  const generate = jest.fn();
  const press = promptEnterToGenerate(generate);
  press(enter({ isComposing: true, keyCode: 13 }));
  expect(generate).not.toHaveBeenCalled();
  const agent = jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 14) Chrome/113.0 Mobile');
  press(enter({ isComposing: true, keyCode: 229 }));
  expect(generate).not.toHaveBeenCalled();
  press(enter({ isComposing: true, keyCode: 13 }));
  expect(generate).toHaveBeenCalledTimes(1);
  agent.mockRestore();
});
