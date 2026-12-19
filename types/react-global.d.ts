declare const React: {
  createElement: (...args: any[]) => any;
  Fragment: unknown;
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => void;
  useState<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void];
};
