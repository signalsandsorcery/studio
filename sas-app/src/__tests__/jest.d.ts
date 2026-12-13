import '@types/jest';

declare global {
  namespace jest {
    interface Matchers<R> {
      toBeTruthy(): R;
      toBeDefined(): R;
      toBeUndefined(): R;
      toEqual(expected: any): R;
      toHaveLength(expected: number): R;
      toHaveProperty(keyPath: string | string[], value?: any): R;
      toHaveBeenCalled(): R;
      toHaveBeenCalledWith(...args: any[]): R;
      toBeGreaterThan(expected: number): R;
      toBeGreaterThanOrEqual(expected: number): R;
      toBeLessThan(expected: number): R;
      toBeLessThanOrEqual(expected: number): R;
      toThrow(error?: string | RegExp | Error | (new (...args: any[]) => any)): R;
      toMatch(expected: string | RegExp): R;
      resolves: Matchers<Promise<R>>;
      // DOM matchers (for @testing-library/react)
      toBeInTheDocument(): R;
      toBeDisabled(): R;
      toBeEnabled(): R;
      toHaveStyle(style: Record<string, string | number>): R;
      toHaveClass(...classNames: string[]): R;
      toHaveAttribute(attr: string, value?: string): R;
      toContainElement(element: HTMLElement | null): R;
      toHaveTextContent(text: string | RegExp): R;
      toHaveValue(value: string | string[] | number): R;
      toBeVisible(): R;
      toBeChecked(): R;
      toHaveFocus(): R;
      not: Matchers<R>;
    }
  }
}

export {};