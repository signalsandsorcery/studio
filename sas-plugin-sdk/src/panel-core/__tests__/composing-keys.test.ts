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
